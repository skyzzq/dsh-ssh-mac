/**
 * Browser-half client presence reporter.
 *
 * Reports one unique id per browser tab so the Host can keep SSH sessions
 * alive while a client is open and close them after the last one goes away.
 * Heartbeats cover crashes where no close event can be delivered.
 */

import { SshApi, type PresenceAction } from './api.ts'

/** sessionStorage key; a tab id is per browsing context, not per origin. */
const CLIENT_ID_KEY = 'dsh-ssh:client-id'

/** Heartbeat cadence; the Host drops a client after 60 s without a beat. */
const HEARTBEAT_MS = 15_000

/** Return a stable id for this tab, without throwing in privacy modes. */
function clientId(): string {
  try {
    const stored = sessionStorage.getItem(CLIENT_ID_KEY)
    if (stored !== null && stored !== '') return stored
    const generated = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`
    sessionStorage.setItem(CLIENT_ID_KEY, generated)
    return generated
  } catch {
    return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

/** Tell the Host that this browser client is present or going away. */
export class BrowserPresence {
  private readonly id: string
  private readonly api: SshApi
  private readonly heartbeatMs: number
  private timer: ReturnType<typeof setInterval> | undefined
  private started = false

  constructor(api: SshApi, heartbeatMs = HEARTBEAT_MS) {
    this.api = api
    this.heartbeatMs = heartbeatMs
    this.id = clientId()
  }

  /** Announce the client; heartbeats start only if the Host enables cleanup. */
  start(): void {
    if (this.started) return
    this.started = true
    window.addEventListener('pagehide', this.onPageHide)
    window.addEventListener('beforeunload', this.onPageHide)
    window.addEventListener('pageshow', this.onPageShow)
    // The open report tells us whether the Host is tracking presence. Only
    // then do we pay for heartbeats; in keep-alive mode this is a no-op.
    void this.api.presence(this.id, 'open', true).then(
      result => { if (this.started && result.enabled === true) this.startHeartbeats() },
      () => undefined,
    )
  }

  private startHeartbeats(): void {
    if (this.timer !== undefined || !this.started) return
    this.timer = setInterval(() => { void this.report('heartbeat') }, this.heartbeatMs)
    this.timer.unref?.()
  }

  /** Stop heartbeats and tell the Host this client is gone. */
  dispose(): void {
    if (!this.started) return
    this.started = false
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    window.removeEventListener('pagehide', this.onPageHide)
    window.removeEventListener('beforeunload', this.onPageHide)
    window.removeEventListener('pageshow', this.onPageShow)
    void this.report('close')
  }

  private report(action: PresenceAction): Promise<void> {
    // keepalive lets the close report survive a page being torn down; the
    // Host's heartbeat timeout is the backstop when even that is lost.
    return this.api.presence(this.id, action, true).then(() => undefined, () => undefined)
  }

  private onPageHide = (event: PageTransitionEvent): void => {
    // A bfcache pagehide is a possible return, not a real close; pageshow
    // re-announces it. A final unload is reported immediately.
    if (!event.persisted) void this.report('close')
  }

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted || !this.started) return
    void this.api.presence(this.id, 'open', true).then(
      result => { if (this.started && result.enabled === true) this.startHeartbeats() },
      () => undefined,
    )
  }
}
