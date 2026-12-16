import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Trust on first use, scoped to this plugin store and stable across DHCP moves. */
export function hostIdentity(storePath: string, alias: string, port: number) {
  const path = storePath + '.known-hosts.json'
  const id = `${alias}:${port}`
  const read = (): Record<string, string> => {
    try {
      const keys = JSON.parse(readFileSync(path, 'utf8'))
      if (!keys || typeof keys !== 'object' || Array.isArray(keys) ||
          Object.values(keys).some(key => typeof key !== 'string' || !key)) throw new Error('invalid key table')
      return keys
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw new Error(`Cannot read SSH known-hosts file ${path}`, { cause: error })
    }
  }
  let expected = read()[id]
  let offered: string | undefined
  const changed = new Error(`SSH host key changed for ${id}. Verify the server key before updating ${path}`)
  return {
    verify(key: Buffer) {
      offered = key.toString('base64')
      return expected === undefined || expected === offered
    },
    failure() {
      return expected !== undefined && offered !== undefined && expected !== offered ? changed : undefined
    },
    // ssh2 emits handshake after proof of possession, before ssh-userauth.
    confirm() {
      if (!offered) throw new Error(`Missing SSH host key for ${id}`)
      if (expected !== undefined) return
      const keys = read()
      if (keys[id] !== undefined && keys[id] !== offered) throw changed
      if (keys[id] === undefined) {
        keys[id] = offered
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        const tmp = `${path}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 })
        renameSync(tmp, path)
      }
      expected = offered
    },
  }
}
