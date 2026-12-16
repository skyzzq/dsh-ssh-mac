/**
 * Verification probes for the three behaviours added on top of MAC-first
 * resolution: identity write-back (mac + address), key-first auth ordering,
 * and MAC seeding when a host is added. Run with:
 * node --experimental-strip-types scratch/verify.ts
 */
import './offline-neighbors.mjs'
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostStore } from '../src/store.ts'
const { buildConnectConfig, DEFAULTS, DEFAULT_IDLE_TIMEOUT_MS, isEncryptedPrivateKey, sweepPool } = await import('../src/engine/connection-pool.ts')
import type { PoolEngine, PoolRecord } from '../src/engine/connection-pool.ts'
import { PresenceRegistry } from '../src/presence.ts'
const { MAC_DEFAULTS, recordConnectionIdentity, resolveMacTarget, invalidateMacCache } = await import('../src/mac/resolve.ts')
import type { SshHostEntry } from '../src/protocol.ts'

const ok = (name: string, pass: boolean, detail = ''): void => {
  if (!pass) process.exitCode = 1
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail === '' ? '' : '  ' + detail))
}

/** A store double: records patches without touching disk. */
function fakeStore(initial: { host: string; mac?: string }) {
  const state = { ...initial }
  return {
    state,
    patches: [] as Array<{ host?: string; mac?: string }>,
    find() { return { host: state.host, ...(state.mac !== undefined ? { mac: state.mac } : {}) } },
    update(_alias: string, patch: { host?: string; mac?: string }) {
      if (patch.host !== undefined) state.host = patch.host
      if (patch.mac !== undefined) state.mac = patch.mac
      this.patches.push(patch)
      return state
    },
  }
}

const opts = { ...MAC_DEFAULTS, sweep: false }

// 1. A record reached by MAC at a new address records that address.
invalidateMacCache()
const moved = fakeStore({ host: '192.168.0.178' })
await recordConnectionIdentity(moved, 'TianJi', '192.168.0.195', opts)
ok('identity: address follows the machine', moved.state.host === '192.168.0.195', JSON.stringify(moved.patches))

// 2. A record with no MAC learns the one the neighbour table knows.
const bare = fakeStore({ host: '192.168.0.195' })
await recordConnectionIdentity(bare, 'TianJi', '192.168.0.195', opts)
ok('identity: MAC learned from neighbour table', bare.state.mac === '20:bd:1d:28:be:d2', String(bare.state.mac))

// 3. A recorded MAC is never overwritten.
const kept = fakeStore({ host: '192.168.0.195', mac: 'aa:bb:cc:dd:ee:ff' })
await recordConnectionIdentity(kept, 'TianJi', '192.168.0.195', opts)
ok('identity: recorded MAC kept', kept.state.mac === 'aa:bb:cc:dd:ee:ff', String(kept.state.mac))

// 4. A public address teaches nothing and rewrites nothing.
const publicHost = fakeStore({ host: '112.91.138.94' })
const publicOutcome = await recordConnectionIdentity(publicHost, 'chx-A100', '112.91.138.94', opts)
ok('identity: public address untouched', publicHost.patches.length === 0 && publicOutcome?.mac === undefined, JSON.stringify(publicHost.patches))

// 5. updateHost=false keeps the stored address.
const frozen = fakeStore({ host: '192.168.0.178' })
await recordConnectionIdentity(frozen, 'TianJi', '192.168.0.195', { ...opts, updateHost: false })
ok('identity: updateHost=false respected', frozen.state.host === '192.168.0.178', String(frozen.state.host))

// 6. Failing resolution still dials the recorded address.
invalidateMacCache()
const fallback = await resolveMacTarget({ alias: 'luoshi', host: '192.168.201.15', mac: 'f0:68:e3:82:1a:2b' }, { ...opts, sweepTimeoutMs: 300 })
ok('resolve: fallback keeps the record dialable', fallback.host === '192.168.201.15', fallback.source + ' ' + String(fallback.durationMs) + 'ms')

// 7. Concurrent callers share one resolution and both get the address.
invalidateMacCache()
const [a, b] = await Promise.all([
  resolveMacTarget({ alias: 'TianJi', host: '192.168.0.178', mac: '20:bd:1d:28:be:d2' }, opts),
  resolveMacTarget({ alias: 'TianJi-alt', host: '192.168.0.178', mac: '20:bd:1d:28:be:d2' }, opts),
])
ok('resolve: concurrent callers agree', a.host === '192.168.0.195' && b.host === '192.168.0.195' && b.alias === 'TianJi-alt', a.source + '/' + b.source)

// 8. Test ordering with an explicit fixture, never a user's private key.
const dir = mkdtempSync(join(tmpdir(), 'ssh-mac-verify-'))
const fixture = join(dir,'identity')
writeFileSync(fixture, 'fixture for config assembly only')
const passwordEntry: SshHostEntry = {
  alias: 'demo',
  host: '192.168.0.195',
  port: 22,
  user: 'nvidia',
  auth: { kind: 'password', password: 'secret', keyPath: fixture },
  proxyJump: [],
  tags: [],
  createdAt: 0,
  updatedAt: 0,
} as SshHostEntry
const keyFirst = buildConnectConfig(passwordEntry, undefined, { ...DEFAULTS, preferKey: true })
ok('auth: key offered first', Array.isArray(keyFirst.authHandler) && (keyFirst.authHandler as string[])[1] === 'publickey' && (keyFirst.authHandler as string[])[2] === 'password', JSON.stringify(keyFirst.authHandler))
const passwordOnly = buildConnectConfig(passwordEntry, undefined, { ...DEFAULTS, preferKey: false })
ok('auth: preferKey=false keeps password-only', passwordOnly.authHandler === undefined && passwordOnly.password === 'secret', String(passwordOnly.authHandler))
// A key-first host may carry a password fallback; publickey must precede it.
const keyWithFallback: SshHostEntry = {
  ...passwordEntry,
  auth: { kind: 'key', keyPath: fixture, password: 'fallback' },
}
const keyFallback = buildConnectConfig(keyWithFallback, undefined, DEFAULTS)
ok('auth: key-first keeps password fallback', keyFallback.password === 'fallback' && Array.isArray(keyFallback.authHandler) && (keyFallback.authHandler as string[])[1] === 'publickey' && (keyFallback.authHandler as string[])[2] === 'password', JSON.stringify(keyFallback.authHandler))

// Exercise the real resolver and ssh2 configuration without opening a socket.
const { Client } = await import('ssh2')
const { SshEngine } = await import('../src/engine.ts')
const { connectChain } = await import('../src/engine/connection-pool.ts')
const hosts = new HostStore(join(dir, 'edit.json'))
const demo = hosts.create({ ...keyWithFallback, mac: '20:bd:1d:28:be:d2' })
const engine = new SshEngine(hosts, { mac: { ...MAC_DEFAULTS, learn: false, updateHost: false } })
const originalConnect = Client.prototype.connect
try {
  for (const [code, count] of [['ECONNREFUSED', 2], ['EHOSTUNREACH', 2], ['ETIMEDOUT', 2], ['auth', 1], ['auth-timeout', 1], ['same', 1]]) {
    invalidateMacCache()
    const calls: string[] = []
    globalThis.fixtureNeighbor = demo.host
    Client.prototype.connect = function(config) {
      calls.push(config.host)
      if (code !== 'same') globalThis.fixtureNeighbor = '192.168.0.196'
      if (code === 'auth-timeout') {
        config.hostVerifier?.(Buffer.from('fixture-key'))
        this.emit('handshake')
      }
      const errno = code === 'same' ? 'ECONNREFUSED' : code === 'auth-timeout' ? 'ETIMEDOUT' : code
      this.emit('error', Object.assign(new Error('fixture'), { code: errno }))
      return this
    }
    await connectChain(engine, demo).then(() => { throw Error('unexpected success') }, e => { if (e.message !== 'fixture') throw e })
    ok('MAC retry ' + code, calls.length === count && calls[0] === demo.host && (count === 1 || calls[1] === '192.168.0.196'), calls.join(','))
  }
  ok('failed connections do not report success', engine.list()[0].lastAuthMethod === undefined)
  for (const [steps, method] of [[2, 'publickey'], [3, 'password'], [4, 'keyboard-interactive']]) {
    Client.prototype.connect = function(config) {
      if (typeof config.authHandler === 'function') for (let i = 0; i < steps; i++) config.authHandler(null, false, () => {})
      this.emit('ready')
      return this
    }
    await connectChain(engine, demo)
    ok('actual auth ' + method, engine.list()[0].lastAuthMethod === method)
  }
} finally {
  Client.prototype.connect = originalConnect
  delete globalThis.fixtureNeighbor
  invalidateMacCache()
  engine.dispose()
}
hosts.update('demo', {auth: {...demo.auth, password: ''}})
ok('blank preserves fallback', hosts.find('demo')?.auth.password === 'fallback')
hosts.update('demo', {fallbackPassword: 'changed'})
ok('replace without key path', hosts.find('demo')?.auth.password === 'changed' && hosts.find('demo')?.auth.keyPath === fixture)
hosts.update('demo', {fallbackPassword: null})
ok('explicit clear removes fallback', hosts.find('demo')?.auth.password === undefined && !hosts.summarize(hosts.find('demo')!).hasFallbackPassword)

// 9. Seeding: a new record picks up the MAC the table already knows.
const seeded = new HostStore(join(dir, 'hosts.json'), join(dir, 'missing-config'), host => host === '192.168.0.195' ? '20:bd:1d:28:be:d2' : undefined)
const created = seeded.create({ alias: 'seeded', host: '192.168.0.195', user: 'nvidia', auth: { kind: 'password', password: 'x' } })
ok('seed: MAC taken at add time', created.mac === '20:bd:1d:28:be:d2', String(created.mac))
const remote = seeded.create({ alias: 'remote', host: '112.91.138.94', user: 'root', auth: { kind: 'password', password: 'x' } })
ok('seed: public host gets no MAC', remote.mac === undefined, String(remote.mac))

// 10. The stored file round-trips the seeded MAC.
const reopened = new HostStore(join(dir, 'hosts.json'), join(dir, 'missing-config'))
ok('store: seeded MAC persisted', reopened.find('seeded')?.mac === '20:bd:1d:28:be:d2', String(reopened.find('seeded')?.mac))

// 11. Reorder: mentioned aliases lead, the rest keep their order, unknown ones
// are ignored, and a partial list never drops a record.
const ordered = reopened.reorder(['ghost', 'remote']).map(entry => entry.alias)
ok('store: reorder leads with the mentioned alias', ordered.join(',') === 'remote,seeded', ordered.join(','))
const restored = reopened.reorder(['seeded', 'remote']).map(entry => entry.alias)
ok('store: reorder persists', restored.join(',') === 'seeded,remote', restored.join(','))
ok('store: reorder keeps every record', new HostStore(join(dir, 'hosts.json'), join(dir, 'missing-config')).list().length === 2, String(reopened.list().length))
writeFileSync(join(dir, 'ignore.txt'), readdirSync(dir).join(','))

// 11. An encrypted key is recognised before ssh2 chokes on it.
const encryptedLegacy = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123\n\nAAAA\n-----END RSA PRIVATE KEY-----\n'
ok('auth: encrypted legacy key detected', isEncryptedPrivateKey(encryptedLegacy))
const openSshEncrypted = '-----BEGIN OPENSSH PRIVATE KEY-----\n'
  + Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    (() => { const b = Buffer.alloc(4); b.writeUInt32BE(9); return b })(),
    Buffer.from('aes256-ctr', 'latin1'),
    Buffer.from('garbage'),
  ]).toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----\n'
ok('auth: encrypted openssh key detected', isEncryptedPrivateKey(openSshEncrypted))
const openSshPlain = '-----BEGIN OPENSSH PRIVATE KEY-----\n'
  + Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    (() => { const b = Buffer.alloc(4); b.writeUInt32BE(4); return b })(),
    Buffer.from('none', 'latin1'),
    Buffer.from('garbage'),
  ]).toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----\n'
ok('auth: plain openssh key accepted', !isEncryptedPrivateKey(openSshPlain))

// 12. A failed resolution is remembered, so the sweep is not repeated on
// every connect.
invalidateMacCache()
const unreachable = { alias: 'offline', host: '10.42.0.7', mac: '02:00:00:00:00:99' }
const first = await resolveMacTarget(unreachable, { ...opts, sweepTimeoutMs: 200 })
const second = await resolveMacTarget(unreachable, { ...opts, sweepTimeoutMs: 200 })
ok('resolve: failure is cached', first.source === 'fallback' && !first.note?.includes('recent resolution failed') && second.note?.includes('recent resolution failed') === true, String(second.note))


// IPv6 link-local: the LAN may stop handing out IPv4 leases entirely.
const { isIpv6Address, isLinkLocalIpv6, formatEndpoint, splitZone } = await import('../src/mac/net-format.ts')
ok('ipv6: zone-qualified literal detected', isIpv6Address('fe80::1%2') === true, 'fe80::1%2')
ok('ipv6: dotted quad is not v6', isIpv6Address('10.147.1.5') === false)
ok('ipv6: link-local recognised', isLinkLocalIpv6('fe80::a0e9:d0f6:5d17:8e68%2') === true)
ok('ipv6: global address rejected', isLinkLocalIpv6('2001:db8::1') === false)
ok('ipv6: zone split', splitZone('fe80::1%12').zone === '12', String(splitZone('fe80::1%12').zone))
ok('ipv6: endpoint bracketed', formatEndpoint('fe80::1%2', 22) === '[fe80::1%2]:22', formatEndpoint('fe80::1%2', 22))
ok('ipv6: v4 endpoint unchanged', formatEndpoint('10.147.1.227', 22) === '10.147.1.227:22')

// Client lifetime: the default idle policy is off, so an old connection is
// never swept; presence cleanup fires once after the last client disappears.
ok('lifetime: default idle sweep disabled', DEFAULT_IDLE_TIMEOUT_MS === 0 && DEFAULTS.idleTimeoutMs === 0, String(DEFAULTS.idleTimeoutMs))
let swept = 0
const fakeRecord = (): PoolRecord => ({
  client: { end: () => { swept += 1 } } as unknown as PoolRecord['client'],
  hops: [],
  idleAt: Date.now() - 10 * 60_000,
  pinned: false,
  broken: false,
  inFlight: 0,
})
const fakePoolEngine = (idleTimeoutMs: number): PoolEngine => ({
  store: {} as PoolEngine['store'],
  opts: { ...DEFAULTS, idleTimeoutMs },
  pool: new Map([['old', fakeRecord()]]),
  acquireQueue: new Map(),
})
sweepPool(fakePoolEngine(0))
ok('lifetime: zero idle keeps connections', swept === 0)
sweepPool(fakePoolEngine(1_000))
ok('lifetime: positive idle closes them', swept === 1, String(swept))
let emptied = 0
const presence = new PresenceRegistry({ onEmpty: () => { emptied += 1 }, graceMs: 5, sweepMs: 60_000 })
presence.touch('tab-a')
presence.close('tab-a')
await new Promise(resolve => setTimeout(resolve, 25))
ok('lifetime: presence fires once after grace', emptied === 1, String(emptied))
presence.touch('tab-b')
presence.close('tab-b')
await new Promise(resolve => setTimeout(resolve, 25))
ok('lifetime: presence re-arms', emptied === 2, String(emptied))
presence.dispose()
rmSync(dir, {recursive:true,force:true})
