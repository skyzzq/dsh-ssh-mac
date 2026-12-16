import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HostStore } from '../src/store.ts'

const windows = process.platform === 'win32'
const host = { alias: 'demo', user: 'tester', host: 'test.invalid' }
const key = { kind: 'key' as const, keyPath: 'dummy-key' }
function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-store-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'store.json')
  return { dir, path, store: new HostStore(path), raw: () => readFileSync(path, 'utf8') }
}

test('credentials round-trip across store instances and only Windows protects them on disk', t => {
  const { path, store, raw } = fixture(t)
  store.create({ ...host, auth: { kind: 'password', password: 'primary-secret' } })
  const passphrase = '中文 🔑\n\"$`  '
  store.create({ ...host, alias: 'second', auth: { ...key, password: 'fallback-secret', passphrase } })
  for (const value of ['primary-secret', 'fallback-secret', '中文 🔑']) assert.equal(raw().includes(value), !windows)
  const fresh = new HostStore(path)
  assert.equal(fresh.find('demo')?.auth.password, 'primary-secret')
  assert.equal(fresh.find('second')?.auth.password, 'fallback-secret')
  assert.equal(fresh.find('second')?.auth.passphrase, passphrase)
  fresh.update('second', { fallbackPassword: 'changed-secret' })
  assert.equal(raw().includes('changed-secret'), !windows)
  assert.equal(new HostStore(path).find('second')?.auth.password, 'changed-secret')
  fresh.update('second', { fallbackPassword: null })
  assert.equal(new HostStore(path).find('second')?.auth.password, undefined)
})

test('legacy credentials stay plaintext until individually updated', t => {
  const { path, store, raw } = fixture(t)
  const auth = { ...key, password: 'legacy-secret', passphrase: 'old-phrase' }
  writeFileSync(path, JSON.stringify({ version: 1, hosts: [{ ...host, auth, proxyJump: [], tags: [] }] }))
  assert.deepEqual(store.find('demo')?.auth, auth)
  store.update('demo', { tags: ['work'], auth: key })
  assert.deepEqual(JSON.parse(raw()).hosts[0].auth, auth)
  store.update('demo', { auth: { ...key, passphrase: 'new-phrase' } })
  assert.ok(raw().includes('legacy-secret'))
  assert.equal(raw().includes('new-phrase'), !windows)
  assert.equal(new HostStore(path).find('demo')?.auth.passphrase, 'new-phrase')
})

test('unreadable DPAPI data blocks reads and writes without quarantine', t => {
  const { dir, path, store, raw } = fixture(t)
  const broken = JSON.stringify({ version: 1, hosts: [{ ...host, auth: { ...key, passwordDpapi: 'AA==' } }] })
  writeFileSync(path, broken)
  assert.throws(() => store.list(), /DPAPI/)
  assert.throws(() => store.create({ ...host, alias: 'other', auth: key }), /DPAPI/)
  assert.deepEqual(readdirSync(dir), ['store.json'])
  assert.equal(raw(), broken)
})

test('failed validation and failed writes leave cached credentials and metadata intact', t => {
  const { path, store, raw } = fixture(t)
  store.create({ ...host, auth: key })
  const before = raw()
  assert.throws(() => store.update('demo', { host: 'bad.invalid', mac: 'bad' }), /mac/)
  assert.equal(store.find('demo')?.host, host.host)
  mkdirSync(path + '.tmp')
  assert.throws(() => store.update('demo', { fallbackPassword: 'unsaved' }))
  assert.equal(store.find('demo')?.auth.password, undefined)
  assert.equal(raw(), before)
})
