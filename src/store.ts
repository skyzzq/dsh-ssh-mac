/**
 * Host config store: one JSON file (`$DSH_HOME/dsh-ssh.json`, defaulting
 * to `~/.dsh`) holding every
 * SSH host entry, written atomically (tmp + rename). Also parses the user's
 * standard `~/.ssh/config` for one-shot import. Windows protects new and
 * changed secrets with current-user DPAPI. Legacy plaintext stays readable.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dshHome } from './dsh-home.ts'
import { decodeCredentials, encodeCredentials } from './credentials.ts'
import type { HostPayload, ImportResult, ImportSkipBlock, ImportSkipReason, SshHostEntry, SshHostSummary } from './protocol.ts'
import { sanitizeMac } from './mac/mac-address.ts'
import { isPrivateIpv4, isSkippedIpv4 } from './mac/net-utils.ts'
import { macFromComments, readSshConfigBlocks } from './ssh-config.ts'

/** File format version. */
const FORMAT_VERSION = 1

/** Store file location: $DSH_HOME/dsh-ssh.json (defaults to ~/.dsh). */
export function storePath(): string {
  return join(dshHome(), 'dsh-ssh.json')
}

/** The user's standard OpenSSH config path. */
export function sshConfigPath(): string {
  return join(homedir(), '.ssh', 'config')
}

interface StoreFile {
  version: number
  hosts: SshHostEntry[]
}

/** Validate the wire shape of a host payload; returns a message or undefined. */
export function validateHostPayload(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return 'body must be a JSON object'
  const p = payload as Record<string, unknown>
  if (typeof p.host !== 'string' || p.host.trim() === '') return 'host is required'
  if (p.mac !== undefined && p.mac !== null && p.mac !== '') {
    if (typeof p.mac !== 'string' || sanitizeMac(p.mac) === undefined) {
      return 'mac must be a unicast hardware address such as aa:bb:cc:dd:ee:ff'
    }
  }
  if (typeof p.user !== 'string' || p.user.trim() === '') return 'user is required'
  const auth = p.auth as Record<string, unknown> | undefined
  if (auth !== undefined) {
    if (typeof auth !== 'object' || auth === null) return 'auth must be an object'
    if (auth.kind !== 'key' && auth.kind !== 'password' && auth.kind !== 'agent') return 'auth.kind must be key, password or agent'
    if (auth.kind === 'key' && (typeof auth.keyPath !== 'string' || auth.keyPath.trim() === '')) {
      return 'auth.keyPath is required for key auth'
    }
    if ((auth.kind === 'password' || auth.kind === 'key') && auth.password !== undefined && typeof auth.password !== 'string') {
      return 'auth.password must be a string when provided'
    }
    if (auth.kind === 'agent' && auth.agentPath !== undefined && typeof auth.agentPath !== 'string') {
      return 'auth.agentPath must be a string when provided'
    }
  }
  if (p.port !== undefined && (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)) {
    return 'port must be an integer in 1..65535'
  }
  if (p.proxyJump !== undefined && (!Array.isArray(p.proxyJump) || p.proxyJump.some(x => typeof x !== 'string' || x === ''))) {
    return 'proxyJump must be an array of alias strings'
  }
  if (p.proxyCommand !== undefined && typeof p.proxyCommand !== 'string') {
    return 'proxyCommand must be a string when provided'
  }
  // OpenSSH resolves ProxyCommand and ProxyJump by "whichever appears first in
  // the config"; a stored entry has no order, so the combination is rejected
  // instead of silently picking one transport.
  const proxyCommand = typeof p.proxyCommand === 'string' ? normalizeProxyCommand(p.proxyCommand) : undefined
  const proxyJump = Array.isArray(p.proxyJump) ? p.proxyJump as string[] : []
  if (proxyCommand !== undefined && proxyJump.length > 0) {
    return 'proxyCommand and proxyJump cannot be combined — pick one transport per host'
  }
  if (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.some(x => typeof x !== 'string'))) {
    return 'tags must be an array of strings'
  }
  if (p.forwardAgent !== undefined && typeof p.forwardAgent !== 'boolean') {
    return 'forwardAgent must be a boolean'
  }
  return undefined
}

/** Alias grammar: letters/digits plus dots, hyphens, underscores (IP/domain aliases included). */
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

/** Validate an alias for creation. */
export function validateAlias(alias: string): string | undefined {
  if (!ALIAS_RE.test(alias)) return 'alias must be letters, digits, dots, hyphens or underscores'
  return undefined
}

/**
 * The host store. Pure file I/O — no cordis dependency, unit-testable.
 */
export class HostStore {
  /** The JSON file path. */
  readonly path: string
  /** Optional override of the ~/.ssh/config path (tests). */
  private readonly sshConfigOverride: string | undefined
  /**
   * Looks up the hardware address behind an IPv4 address, normally the
   * platform neighbour table. Injected so the store stays file-only and
   * testable; absent means "never seed a MAC".
   */
  private readonly neighborMac: ((host: string) => string | undefined) | undefined

  /**
   * @param path - store file path (defaults to the standard location).
   * @param sshConfigOverride - ssh config path override (tests only).
   * @param neighborMac - address → hardware address lookup used when a new
   *   record names no MAC (the plugin passes the neighbour table).
   */
  constructor(path?: string, sshConfigOverride?: string, neighborMac?: (host: string) => string | undefined) {
    this.path = resolve(path ?? storePath())
    this.sshConfigOverride = sshConfigOverride
    this.neighborMac = neighborMac
  }

  /**
   * The hardware address to seed a new record with: the one the neighbour
   * table already maps to the address being added. Only a private, routable
   * address can be identified this way — a public one is reached through
   * something that has no hardware address to learn.
   * @param host - the address the new record names.
   * @returns the hardware address, or undefined when nothing is known.
   */
  private seedMac(host: string): string | undefined {
    if (this.neighborMac === undefined) return undefined
    if (!isPrivateIpv4(host) || isSkippedIpv4(host)) return undefined
    try {
      return sanitizeMac(this.neighborMac(host))
    } catch {
      // A neighbour table that cannot be read must never block an add.
      return undefined
    }
  }

  /** Load all entries (empty store when the file is absent). */
  list(): SshHostEntry[] {
    const file = this.load()
    return file.hosts
  }

  /** Find one entry by alias. */
  find(alias: string): SshHostEntry | undefined {
    return this.list().find(entry => entry.alias === alias)
  }

  /** Secret-free projection for the browser and agent surfaces. */
  summarize(entry: SshHostEntry): SshHostSummary {
    let keyReady = true
    if (entry.auth.kind === 'key' && entry.auth.keyPath) {
      keyReady = existsSync(expandHome(entry.auth.keyPath))
    } else if (entry.auth.kind === 'agent') {
      keyReady = false
    }
    return {
      alias: entry.alias,
      host: entry.host,
      ...(entry.mac !== undefined ? { mac: entry.mac } : {}),
      port: entry.port,
      user: entry.user,
      auth: entry.auth.kind,
      ...(entry.auth.kind === 'key' && entry.auth.password ? {hasFallbackPassword: true} : {}),
      keyReady,
      proxyJump: [...entry.proxyJump],
      ...(entry.proxyCommand !== undefined ? { proxyCommand: entry.proxyCommand } : {}),
      // Optional fields are spread conditionally: the tool bridge rejects
      // undefined-valued properties as non-lossless JSON.
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.environment !== undefined ? { environment: entry.environment } : {}),
      tags: [...entry.tags],
      ...(entry.location !== undefined ? { location: entry.location } : {}),
      // Always a definite boolean, unlike the conditional optional fields:
      // the tool bridge rejects undefined-valued JSON properties.
      forwardAgent: entry.forwardAgent === true,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }
  }

  /** Create one entry. Throws on alias collision or invalid payload. */
  create(payload: HostPayload): SshHostEntry {
    const alias = payload.alias?.trim()
    if (!alias) throw new Error('alias is required')
    const aliasError = validateAlias(alias)
    if (aliasError !== undefined) throw new Error(aliasError)
    const bodyError = validateHostPayload(payload)
    if (bodyError !== undefined) throw new Error(bodyError)
    if (payload.auth === undefined) throw new Error('auth is required')
    const file = this.load()
    if (file.hosts.some(entry => entry.alias === alias)) throw new Error(`alias '${alias}' already exists`)
    const now = Date.now()
    const entry: SshHostEntry = {
      alias,
      host: payload.host.trim(),
      mac: sanitizeMac(payload.mac) ?? this.seedMac(payload.host.trim()),
      port: payload.port ?? 22,
      user: payload.user.trim(),
      auth: {
        kind: payload.auth.kind,
        keyPath: payload.auth.kind === 'key' ? expandHome(payload.auth.keyPath?.trim() ?? '') : undefined,
        passphrase: payload.auth.kind === 'key' ? payload.auth.passphrase ?? undefined : undefined,
        // A key-first host may carry a password as a fallback (tried only
        // after publickey), so keep it for both key and password kinds.
        password: payload.auth.kind === 'key' || payload.auth.kind === 'password' ? payload.auth.password : undefined,
        agentPath: payload.auth.kind === 'agent' ? normalizeAgentPath(payload.auth.agentPath) : undefined,
      },
      proxyJump: [...(payload.proxyJump ?? [])],
      proxyCommand: normalizeProxyCommand(payload.proxyCommand),
      description: payload.description?.trim() || undefined,
      environment: payload.environment?.trim() || undefined,
      tags: [...(payload.tags ?? [])].map(tag => tag.trim()).filter(tag => tag !== ''),
      location: payload.location?.trim() || undefined,
      // Stored only when enabled, so a store file written without agent
      // forwarding stays byte-identical to the pre-feature format.
      forwardAgent: payload.forwardAgent === true ? true : undefined,
      createdAt: now,
      updatedAt: now,
    }
    file.hosts.push(entry)
    this.save(file)
    return entry
  }

  /** Update the fields present in `patch`; unknown aliases throw. */
  update(alias: string, patch: Partial<HostPayload>): SshHostEntry {
    const file = this.load()
    const entry = file.hosts.find(candidate => candidate.alias === alias)
    if (entry === undefined) throw new Error(`alias '${alias}' not found`)
    // Partial-patch validation: only the present fields are checked (a
    // caller may update just tags without resending host/user).
    if (patch.host !== undefined && (typeof patch.host !== 'string' || patch.host.trim() === '')) {
      throw new Error('host is required')
    }
    if (patch.user !== undefined && (typeof patch.user !== 'string' || patch.user.trim() === '')) {
      throw new Error('user is required')
    }
    if (patch.port !== undefined && (typeof patch.port !== 'number' || !Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) {
      throw new Error('port must be an integer in 1..65535')
    }
    if (patch.proxyJump !== undefined && (!Array.isArray(patch.proxyJump) || patch.proxyJump.some(x => typeof x !== 'string' || x === ''))) {
      throw new Error('proxyJump must be an array of alias strings')
    }
    if (patch.proxyCommand !== undefined && typeof patch.proxyCommand !== 'string') {
      throw new Error('proxyCommand must be a string when provided')
    }
    if (patch.forwardAgent !== undefined && typeof patch.forwardAgent !== 'boolean') {
      throw new Error('forwardAgent must be a boolean')
    }
    // The mutual exclusion is checked on the MERGED view: a patch that only
    // adds one transport must not slip past a stored value of the other.
    const mergedProxyCommand = patch.proxyCommand !== undefined
      ? normalizeProxyCommand(patch.proxyCommand)
      : entry.proxyCommand
    if (mergedProxyCommand !== undefined && (patch.proxyJump ?? entry.proxyJump).length > 0) {
      throw new Error('proxyCommand and proxyJump cannot be combined — pick one transport per host')
    }
    if (patch.tags !== undefined && (!Array.isArray(patch.tags) || patch.tags.some(x => typeof x !== 'string'))) {
      throw new Error('tags must be an array of strings')
    }
    if (patch.host !== undefined) entry.host = patch.host.trim()
    // An empty string clears the MAC (back to plain address dialling); any
    // other value must canonicalise to a unicast hardware address.
    if (patch.mac !== undefined) {
      const raw = patch.mac.trim()
      if (raw === '') {
        entry.mac = undefined
      } else {
        const mac = sanitizeMac(raw)
        if (mac === undefined) throw new Error('mac must be a unicast hardware address such as aa:bb:cc:dd:ee:ff')
        entry.mac = mac
      }
    }
    if (patch.port !== undefined) entry.port = patch.port
    if (patch.user !== undefined) entry.user = patch.user.trim()
    if (patch.fallbackPassword !== undefined) {
      if ((patch.auth?.kind ?? entry.auth.kind) !== 'key') throw new Error('fallbackPassword requires key auth')
      if (patch.fallbackPassword !== null && typeof patch.fallbackPassword !== 'string') throw new Error('invalid fallbackPassword')
      if (patch.auth?.password) throw new Error('conflicting password fields')
    }
    if (patch.auth !== undefined) {
      const auth = patch.auth
      if (auth.kind !== 'key' && auth.kind !== 'password' && auth.kind !== 'agent') throw new Error('auth.kind must be key, password or agent')
      if (auth.kind === 'key' && (typeof auth.keyPath !== 'string' || auth.keyPath.trim() === '')) {
        throw new Error('auth.keyPath is required for key auth')
      }
      if ((auth.kind === 'password' || auth.kind === 'key') && auth.password !== undefined && typeof auth.password !== 'string') {
        throw new Error('auth.password must be a string when provided')
      }
      if (auth.kind === 'agent' && auth.agentPath !== undefined && typeof auth.agentPath !== 'string') {
        throw new Error('auth.agentPath must be a string when provided')
      }
      // A changed key path with no passphrase means the new key has none;
      // only keep the old passphrase when the key path is unchanged.
      const keyChanged = auth.kind === 'key'
        && auth.keyPath !== undefined
        && expandHome(auth.keyPath.trim()) !== entry.auth.keyPath
      entry.auth = {
        kind: auth.kind,
        keyPath: auth.kind === 'key' ? expandHome(auth.keyPath?.trim() ?? '') : undefined,
        passphrase: auth.kind === 'key'
          ? (auth.passphrase !== undefined ? auth.passphrase : (keyChanged ? undefined : entry.auth.passphrase))
          : undefined,
        // Key-first hosts may carry a password fallback. The browser never
        // round-trips secrets, so an omitted password on update keeps the
        // stored one (same PATCH semantics as passphrase).
        password: auth.kind === 'key' || auth.kind === 'password'
          ? (auth.password || (auth.kind === entry.auth.kind ? entry.auth.password : undefined))
          : undefined,
        agentPath: auth.kind === 'agent'
          ? (auth.agentPath !== undefined ? normalizeAgentPath(auth.agentPath) : entry.auth.agentPath)
          : undefined,
      }
    }
    if (patch.fallbackPassword === null) delete entry.auth.password
    else if (patch.fallbackPassword) entry.auth.password = patch.fallbackPassword
    if (patch.proxyJump !== undefined) entry.proxyJump = [...patch.proxyJump]
    if (patch.proxyCommand !== undefined) entry.proxyCommand = mergedProxyCommand
    if (patch.description !== undefined) entry.description = patch.description.trim() || undefined
    if (patch.environment !== undefined) entry.environment = patch.environment.trim() || undefined
    if (patch.tags !== undefined) entry.tags = [...patch.tags].map(tag => tag.trim()).filter(tag => tag !== '')
    if (patch.location !== undefined) entry.location = patch.location.trim() || undefined
    // PATCH semantics: an omitted key keeps the stored value, false clears it.
    if (patch.forwardAgent !== undefined) entry.forwardAgent = patch.forwardAgent === true ? true : undefined
    entry.updatedAt = Date.now()
    this.save(file)
    return entry
  }

  /** Remove one entry. */
  delete(alias: string): void {
    const file = this.load()
    const index = file.hosts.findIndex(candidate => candidate.alias === alias)
    if (index < 0) throw new Error(`alias '${alias}' not found`)
    file.hosts.splice(index, 1)
    this.save(file)
  }

  /**
   * Store the list in the given order (drag-and-drop in the panel).
   *
   * Aliases the caller does not mention keep their relative order after the
   * mentioned ones, and unknown aliases are ignored: the panel can reorder a
   * filtered view without ever dropping a record it did not display.
   * @param aliases - aliases in their new order.
   * @returns the stored entries in the persisted order.
   */
  reorder(aliases: string[]): SshHostEntry[] {
    const file = this.load()
    const pending = new Map(file.hosts.map(entry => [entry.alias, entry]))
    const ordered: SshHostEntry[] = []
    for (const alias of aliases) {
      const entry = pending.get(alias)
      if (entry === undefined) continue
      pending.delete(alias)
      ordered.push(entry)
    }
    for (const entry of file.hosts) {
      if (pending.delete(entry.alias)) ordered.push(entry)
    }
    file.hosts = ordered
    this.save(file)
    return ordered
  }

  /**
   * Import hosts from `~/.ssh/config`: Host blocks with a single non-wildcard
   * pattern become entries (a missing HostName falls back to the pattern
   * itself; key auth via IdentityFile; jump hosts via ProxyJump; ProxyCommand
   * kept verbatim). `Include` files are expanded, and `Match` blocks,
   * wildcard patterns, and aliases that already exist are skipped with a
   * reason instead of silently disappearing.
   * @returns import statistics.
   */
  importFromSshConfig(): ImportResult {
    // Per-run statistics: a later import must not report earlier runs' skips.
    this.skippedBlocks = []
    const configPath = this.sshConfigOverride ?? sshConfigPath()
    if (!existsSync(configPath)) return { parsed: 0, added: 0, skipped: 0, skippedBlocks: [] }
    const { blocks, skipped } = readSshConfigBlocks(configPath)
    this.skippedBlocks = [...skipped]
    const skip = (name: string, reason: ImportSkipReason): void => {
      if (name === '') return
      if (this.skippedBlocks.some(block => block.name === name)) return
      this.skippedBlocks.push({ name, reason })
    }
    let added = 0
    for (const block of blocks) {
      const pattern = block.pattern.split(/\s+/)[0]
      if (pattern.includes('*') || pattern.includes('?')) {
        skip(pattern, 'wildcard')
        continue
      }
      if (this.list().some(entry => entry.alias === pattern)) {
        skip(pattern, 'existing')
        continue
      }
      // A block without HostName is a usable OpenSSH entry: the Host pattern
      // itself is the hostname.
      const hostName = block.props.hostname !== undefined && block.props.hostname !== ''
        ? block.props.hostname
        : pattern
      const payload: HostPayload = {
        alias: pattern,
        host: hostName,
        // A `# MacAddress` marker in the block (or directly above it) is the
        // hardware address this plugin keys the host on.
        mac: macFromComments(block.comments),
        port: block.props.port !== undefined ? Number.parseInt(block.props.port, 10) : 22,
        user: block.props.user ?? process.env.USER ?? 'root',
        auth: {
          kind: block.props.identityfile !== undefined
            ? 'key'
            : block.props.identityagent !== undefined && block.props.identityagent.toLowerCase() !== 'none'
              ? 'agent'
              : 'password',
          keyPath: block.props.identityfile,
          password: block.props.password,
          agentPath: block.props.identityagent !== undefined && block.props.identityagent.toLowerCase() !== 'none'
            ? normalizeAgentPath(block.props.identityagent)
            : undefined,
        },
        proxyJump: block.props.proxyjump !== undefined
          ? block.props.proxyjump.split(',').map(hop => hop.trim()).filter(hop => hop !== '')
          : [],
        proxyCommand: block.props.proxycommand,
        description: block.props.description,
        environment: block.props.environment,
        tags: (block.props.tags ?? '').split(',').map(tag => tag.trim()).filter(tag => tag !== ''),
        location: block.props.location,
        forwardAgent: parseForwardAgentValue(block.props.forwardagent),
      }
      try {
        this.create(payload)
        added += 1
      } catch {
        // Unusable entry (bad alias grammar, conflicting transports, ...).
        skip(pattern, 'invalid')
      }
    }
    return { parsed: blocks.length, added, skipped: this.skippedBlocks.length, skippedBlocks: [...this.skippedBlocks] }
  }

  private skippedBlocks: ImportSkipBlock[] = []

  /**
   * Last parsed store keyed by file identity. list/find ride every acquire
   * and GUI refresh; re-reading and re-parsing the whole file each call is
   * wasted work when the file has not changed. Any save invalidates.
   */
  private cache: { mtimeMs: number; size: number; file: StoreFile; stored: SshHostEntry[] } | undefined

  private load(): StoreFile {
    let stats: { mtimeMs: number; size: number }
    try {
      stats = statSync(this.path)
    } catch (error) {
      this.cache = undefined
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { version: FORMAT_VERSION, hosts: [] }
    }
    if (this.cache !== undefined && this.cache.mtimeMs === stats.mtimeMs && this.cache.size === stats.size) {
      return structuredClone(this.cache.file)
    }
    this.cache = undefined
    const text = readFileSync(this.path, 'utf8')
    let parsed: StoreFile
    try {
      parsed = JSON.parse(text) as StoreFile
      if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.hosts)) {
        throw new Error('store file shape invalid')
      }
    } catch {
      // A corrupt store must not brick the plugin — and must not be silently
      // overwritten by the next save: rename it aside for manual recovery
      // (the plugin then starts from an empty list).
      this.cache = undefined
      try {
        renameSync(this.path, `${this.path}.corrupt-${Date.now()}`)
      } catch { /* best effort */ }
      return { version: FORMAT_VERSION, hosts: [] }
    }
    // A different Windows account or unavailable DPAPI does not mean corrupt JSON.
    const file = { ...parsed, hosts: decodeCredentials(parsed.hosts) }
    this.cache = { mtimeMs: stats.mtimeMs, size: stats.size, file, stored: parsed.hosts }
    return structuredClone(file)
  }

  private save(file: StoreFile): void {
    const dir = dirname(this.path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = this.path + '.tmp'
    // Secrets live in this file: keep it readable by the owner only. The
    // tmp file carries the 0600 mode through the rename.
    const hosts = encodeCredentials(file.hosts, this.cache?.file.hosts, this.cache?.stored)
    writeFileSync(tmp, JSON.stringify({ ...file, hosts }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.path)
    this.cache = undefined
  }
}

/** Normalize an agent endpoint for storage: trim, expand `~`, and resolve the SSH_AUTH_SOCK token. */
export function normalizeAgentPath(agentPath: string | undefined): string | undefined {
  const trimmed = agentPath?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  if (trimmed === 'SSH_AUTH_SOCK' || trimmed === '$SSH_AUTH_SOCK') {
    const sock = process.env.SSH_AUTH_SOCK
    return sock !== undefined && sock !== '' ? sock : undefined
  }
  return expandHome(trimmed)
}

/**
 * Normalize a ProxyCommand for storage: trim, and treat an empty value or
 * OpenSSH's `none` keyword as "no proxy command" (an explicit clear).
 */
export function normalizeProxyCommand(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  if (trimmed.toLowerCase() === 'none') return undefined
  return trimmed
}

/**
 * Read an ssh_config `ForwardAgent` value into the stored boolean flag. Only
 * an explicit yes/true/on enables forwarding; an absent value, no/false/off,
 * and anything unrecognized leave it off instead of failing the import — an
 * unknown keyword must never cost the user the whole Host block.
 */
export function parseForwardAgentValue(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return value === 'yes' || value === 'true' || value === 'on'
}

/** Expand a leading `~` in a filesystem path. */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}
