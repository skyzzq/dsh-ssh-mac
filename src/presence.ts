/**
 * Browser-client presence tracking for the SSH plugin.
 *
 * DSH itself exposes no "a web page was closed" event to plugins, and a PTY
 * shell is deliberately kept alive across panel switches and socket drops.
 * To make connections follow the client lifetime without changing DSH, the
 * browser half reports an open client id, heartbeats it, and sends a close on
 * page hide; the Host drops a client after a missed heartbeat window and, once
 * no client remains, closes SSH connections and terminal sessions.
 *
 * This is NOT the SSH keepalive. SSH connections are kept alive on the Host by
 * ssh2's own keepalive (keepaliveIntervalMs / keepaliveCountMax); the heartbeat
 * here only answers "is a browser still open?". When `enabled` is false
 * (keep-alive mode) the registry ignores all reports and never triggers cleanup.
 *
 * A short grace window absorbs navigations that close one page and open
 * another, so a momentary empty set does not tear down a live session.
 */

/**
 * Heartbeat after which a client is considered gone. Kept generous (5 min)
 * because background browser tabs throttle timers to ~1/min — a shorter window
 * would reap SSH connections the user is still relying on.
 */
export const PRESENCE_TIMEOUT_MS = 300_000

/** Grace period after the last client disappears before cleaning up. */
export const PRESENCE_GRACE_MS = 3_000

/** How often the Host checks for stale clients. */
const SWEEP_INTERVAL_MS = 5_000

/** One tracked browser client. */
interface PresenceClient {
  lastSeen: number
}

/** Injectable dependencies (tests supply a clock and shorter windows). */
export interface PresenceDeps {
  /** Called once when no clients remain after the grace window. */
  onEmpty(): void
  /** Current time in ms (defaults to Date.now). */
  now?: () => number
  /** Heartbeat timeout in ms. */
  timeoutMs?: number
  /** Grace window in ms. */
  graceMs?: number
  /** Sweep cadence in ms. */
  sweepMs?: number
  /** When false, reports are ignored and cleanup never fires. */
  enabled?: boolean
}

/**
 * Tracks live browser clients and reports the empty transition at most once
 * per empty period (a later client re-arms it).
 */
export class PresenceRegistry {
  private readonly clients = new Map<string, PresenceClient>()
  private readonly deps: PresenceDeps
  private readonly timeoutMs: number
  private readonly graceMs: number
  private readonly sweepTimer: ReturnType<typeof setInterval>
  private graceTimer: ReturnType<typeof setTimeout> | undefined
  private emptyReported = false
  private enabledFlag: boolean

  constructor(deps: PresenceDeps) {
    this.deps = deps
    this.timeoutMs = deps.timeoutMs ?? PRESENCE_TIMEOUT_MS
    this.graceMs = deps.graceMs ?? PRESENCE_GRACE_MS
    this.enabledFlag = deps.enabled ?? true
    this.sweepTimer = setInterval(() => this.sweep(), deps.sweepMs ?? SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }

  /** Whether presence-based cleanup is active (read by the browser half). */
  get enabled(): boolean {
    return this.enabledFlag
  }

  /** Toggle keep-alive mode. Disabling cancels any armed cleanup immediately. */
  setEnabled(enabled: boolean): void {
    if (this.enabledFlag === enabled) return
    this.enabledFlag = enabled
    if (!enabled) {
      this.cancelGrace()
      this.clients.clear()
      this.emptyReported = false
    }
  }

  /** Register or refresh a client id. Returns true when it was previously unseen. */
  touch(clientId: string): boolean {
    if (!this.enabledFlag) return false
    const now = this.deps.now?.() ?? Date.now()
    const existing = this.clients.get(clientId)
    if (existing !== undefined) {
      existing.lastSeen = now
      return false
    }
    this.clients.set(clientId, { lastSeen: now })
    // A returning client cancels an armed cleanup and re-arms the empty state.
    this.cancelGrace()
    this.emptyReported = false
    return true
  }

  /** Explicit close from a client (page hide / plugin unload). */
  close(clientId: string): void {
    if (!this.enabledFlag) return
    if (!this.clients.delete(clientId)) return
    this.armGraceIfEmpty()
  }

  /** Number of clients currently considered alive (diagnostics/tests). */
  size(): number {
    return this.clients.size
  }

  /** Drop clients whose heartbeat expired, then arm cleanup if none remain. */
  private sweep(): void {
    if (!this.enabledFlag) return
    const now = this.deps.now?.() ?? Date.now()
    let changed = false
    for (const [id, client] of this.clients) {
      if (now - client.lastSeen > this.timeoutMs) {
        this.clients.delete(id)
        changed = true
      }
    }
    if (changed) this.armGraceIfEmpty()
  }

  /** Schedule the onEmpty callback after the grace window, once. */
  private armGraceIfEmpty(): void {
    if (this.clients.size !== 0 || this.emptyReported) return
    this.cancelGrace()
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined
      if (!this.enabledFlag || this.clients.size !== 0 || this.emptyReported) return
      this.emptyReported = true
      this.deps.onEmpty()
    }, this.graceMs)
    this.graceTimer.unref?.()
  }

  private cancelGrace(): void {
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer)
      this.graceTimer = undefined
    }
  }

  /** Stop tracking (plugin dispose). */
  dispose(): void {
    clearInterval(this.sweepTimer)
    this.cancelGrace()
    this.clients.clear()
  }
}
