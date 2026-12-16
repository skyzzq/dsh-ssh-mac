import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import ssh2 from 'ssh2'
import './offline-neighbors.mjs'
import { HostStore } from '../src/store.ts'
const { Server, utils } = ssh2
const { SshEngine } = await import('../src/engine.ts')
const { connectChain } = await import('../src/engine/connection-pool.ts')
const { MAC_DEFAULTS, invalidateMacCache } = await import('../src/mac/resolve.ts')

// No external SSH daemon, neighbour lookup, default key or user store.
test('loopback SSH verifies the server before authentication, across address changes and jumps', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-identity-'))
  const store = new HostStore(join(dir, 'hosts.json'))
  const engine = new SshEngine(store, { mac: { ...MAC_DEFAULTS, enabled: false, updateHost: false, learn: false }, connectTimeoutMs: 3000 })
  const user = utils.generateKeyPairSync('ed25519')
  const keyPath = join(dir, 'key')
  writeFileSync(keyPath, user.private, { mode: 0o600 })
  let mode = 'publickey'
  let attempts = 0
  let port = 0
  const start = async () => {
    const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, client => {
      client.on('error', () => {}) // the client closes on a rejected host key
      client.on('authentication', ctx => {
        attempts++
        if (ctx.method !== mode) return ctx.reject([mode])
        if (ctx.method === 'publickey') {
          const key = utils.parseKey(user.public)
          if (ctx.key.data.equals(key.getPublicSSH()) && (!ctx.signature || key.verify(ctx.blob, ctx.signature) === true)) return ctx.accept()
        }
        if (ctx.method === 'password' && ctx.password === 'test-only') return ctx.accept()
        if (ctx.method === 'keyboard-interactive') {
          return ctx.prompt([{ prompt: 'Password: ', echo: false }], answers => answers[0] === 'test-only' ? ctx.accept() : ctx.reject())
        }
        ctx.reject()
      })
    })
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    port = server.address().port
    return server
  }
  let server = await start()
  const stop = async () => {
    const closed = once(server, 'close')
    server.close()
    await closed
  }
  const entry = { alias: 'demo', host: '127.0.0.1', user: 'test', port, tags: [], proxyJump: [],
    auth: { kind: 'key', keyPath, password: 'test-only' }, createdAt: 0, updatedAt: 0 }
  const original = ssh2.Client.prototype.connect
  try {
    for (mode of ['publickey', 'password', 'keyboard-interactive']) {
      const { client } = await connectChain(engine, { ...entry, host: mode === 'password' ? 'localhost' : entry.host })
      client.end()
      assert.equal(engine.lastAuth.get(entry.alias), mode)
    }
    const mac = '20:bd:1d:28:be:d2'
    const calls: string[] = []
    store.create({ ...entry, mac })
    engine.opts.mac = { ...MAC_DEFAULTS, enabled: true, learn: false, updateHost: true }
    // Keep the production resolver, but route all virtual LAN endpoints to loopback.
    ssh2.Client.prototype.connect = function(config) {
      calls.push(config.host)
      if (config.host === '192.168.0.195') {
        globalThis.fixtureNeighbor = '192.168.0.196'
        this.emit('error', Object.assign(new Error('expired lease'), { code: 'EHOSTUNREACH' }))
        return this
      }
      return original.call(this, { ...config, host: '127.0.0.1' })
    }
    const moved = await connectChain(engine, store.find('demo')!)
    moved.client.end()
    assert.deepEqual(calls, ['192.168.0.195', '192.168.0.196'])
    assert.equal(store.find('demo')?.host, '192.168.0.196')
    await stop()
    server = await start()
    attempts = 0
    const denied = async (candidate, pattern) => {
      await assert.rejects(async () => {
        const { client } = await connectChain(engine, candidate)
        client.end()
      }, pattern)
      assert.equal(attempts, 0, 'rejected host must not see even the none authentication probe')
    }
    await denied(entry, /host key changed/i)
    globalThis.fixtureNeighbor = '192.168.0.197'
    invalidateMacCache(mac)
    await denied(store.find('demo'), /host key changed/i)
    assert.equal(store.find('demo')?.host, '192.168.0.196', 'never save an address rejected by host verification')
    await denied({ ...entry, alias: 'target', proxyJump: ['demo'] }, /hop .*host key changed/i)
    const file = store.path + '.known-hosts.json'
    assert.ok(!readFileSync(file, 'utf8').includes('test-only'))
    writeFileSync(file, '{')
    await denied(entry, /known-hosts/i)
    assert.equal(readFileSync(file, 'utf8'), '{')
  } finally {
    ssh2.Client.prototype.connect = original
    delete globalThis.fixtureNeighbor
    invalidateMacCache()
    engine.dispose()
    await stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
