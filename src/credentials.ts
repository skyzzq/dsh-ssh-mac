import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import type { SshHostEntry } from './protocol.ts'

const fields = ['password', 'passphrase'] as const
type ProtectedAuth = SshHostEntry['auth'] & { passwordDpapi?: string; passphraseDpapi?: string }

// One Windows PowerShell process per batch. Base64 keeps the pipe independent
// of console code pages. Never include input, stdout or stderr in errors.
function dpapi(operation: 'Protect' | 'Unprotect', values: string[]): string[] {
  if (!values.length) return []
  if (process.platform !== 'win32') throw new Error('DPAPI credentials require the original Windows user')
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    while ($null -ne ($line = [Console]::ReadLine())) {
      $bytes = [Convert]::FromBase64String($line)
      $result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, $scope)
      [Console]::WriteLine([Convert]::ToBase64String($result))
    }`
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: values.join('\n') + '\n', encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  const rows = result.stdout?.split(/\r?\n/)
  if (result.status !== 0 || !rows || rows.pop() !== '' || rows.length !== values.length) {
    throw new Error(`Windows DPAPI ${operation} failed. Check the Windows user and PowerShell availability.`)
  }
  return rows
}

export function decodeCredentials(stored: SshHostEntry[]): SshHostEntry[] {
  const hosts = structuredClone(stored)
  const values: string[] = []
  const assign: ((value: string) => void)[] = []
  for (const { auth } of hosts) {
    const disk: ProtectedAuth = auth
    for (const field of fields) {
      const key = `${field}Dpapi` as const
      const value = disk[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('Invalid DPAPI credential')
      values.push(value)
      assign.push(plain => { auth[field] = Buffer.from(plain, 'base64').toString('utf8') })
      delete disk[key]
    }
  }
  dpapi('Unprotect', values).forEach((value, i) => assign[i](value))
  return hosts
}

/** Reuse each unchanged field's original representation, including legacy plaintext. */
export function encodeCredentials(hosts: SshHostEntry[], original: SshHostEntry[] = [], stored: SshHostEntry[] = []): SshHostEntry[] {
  if (process.platform !== 'win32') return hosts
  const previous = new Map(original.map((host, i) => [host.alias, { plain: host.auth, disk: stored[i].auth as ProtectedAuth }]))
  const output = structuredClone(hosts)
  const values: string[] = []
  const assign: ((value: string) => void)[] = []
  for (const { alias, auth } of output) {
    const old = previous.get(alias)
    const disk: ProtectedAuth = auth
    for (const field of fields) {
      const value = auth[field]
      if (value === undefined) continue
      const key = `${field}Dpapi` as const
      if (old?.plain[field] === value) {
        if (old.disk[key] === undefined) continue
        disk[key] = old.disk[key]
      } else {
        if (typeof value !== 'string') throw new Error(`Invalid auth.${field}`)
        values.push(Buffer.from(value).toString('base64'))
        assign.push(cipher => { disk[key] = cipher })
      }
      delete auth[field]
    }
  }
  dpapi('Protect', values).forEach((value, i) => assign[i](value))
  return output
}
