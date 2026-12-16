/**
 * SSH panel controller: the single owner of the panel's view state.
 *
 * Framework-free (structural runtime faces, task-board core/controller.ts
 * style) so the sidebar row and the React panel share one tiny subscription
 * surface. The state lives only for the browser session (no persistence).
 *
 * The active tab, the hosts-tab connect request, the terminal tabs and their
 * host session ids live here rather than inside the panel components: the
 * layout mounts a keyed page only while its panel is selected, so
 * component-local state would reset the tab on every panel switch and lose
 * the ids a reattach needs.
 *
 * Terminal tabs (issue #1950) are records, not sockets. One tab is the tab
 * shown in the single xterm; a tab that is not shown either owns a detached
 * host session (reattached by id, which replays the host scrollback) or no
 * session at all. The controller is also the place where a still-connecting
 * socket is adopted when a view goes away: a connection that has not reported
 * its session id yet cannot be detached, so dropping it would leave the host
 * PTY with no owner (the orphan the reference implementation produced).
 */

import type { TerminalConnection } from '../api.ts'

/** The panel's tab identifiers. */
export type SshTab = 'hosts' | 'terminal' | 'transfer' | 'tunnels' | 'cluster'

/** Stable id shared by the sidebar panel row and the main-slot page. */
export const SSH_PANEL_ID = 'ssh'

/** Lifecycle of one terminal tab. */
export type TerminalTabStatus =
  /** Socket open, the host has not reported a session id yet. */
  | 'connecting'
  /** The host reported a session id; the shell is live. */
  | 'connected'
  /** The remote shell ended. The tab keeps its screen; the session id is cleared. */
  | 'exited'
  /** The connection failed. The tab keeps the reason; the session id is cleared. */
  | 'error'

/** A keyboard-interactive challenge waiting for this tab's answer. */
export interface TerminalAuthPrompt {
  name: string
  instructions: string
  prompts: Array<{ prompt: string; echo: boolean }>
}

/** One terminal tab, independent of the socket that currently serves it. */
export interface TerminalTabRecord {
  /** Local tab id, stable across panel switches (never the host session id). */
  id: string
  /** Host alias this tab opened. Several tabs may share one alias. */
  alias: string
  status: TerminalTabStatus
  /** Host-side PTY session id, present only while the shell is live. */
  sessionId?: string
  /** Exit or failure text for the `exited` / `error` states. */
  detail?: string
  /** Code of a close that never reached the host; the tab is kept. */
  closeError?: string
  /** Challenge captured for this tab, whoever was on screen when it arrived. */
  authPrompt?: TerminalAuthPrompt
  /**
   * The answer being typed for {@link TerminalTabRecord.authPrompt}, owned by
   * this tab: one shared draft let a challenge on tab B inherit (and submit)
   * the characters typed for tab A.
   */
  authAnswers?: string[]
}

/** The terminal fields a later step may change on one tab. */
export type TerminalTabPatch = Omit<TerminalTabRecord, 'id' | 'alias'>

/** What to do with an adopted connection once the host reports its session. */
export type TerminalLinkIntent = 'detach' | 'close'

/** Immutable controller snapshot for UI subscriptions. */
export interface PanelControllerSnapshot {
  /** Whether the center column shows this panel. */
  panelOpen: boolean
  /** Whether the panel is displayed as a floating window over the application. */
  isFloating: boolean
  /** Whether the floating window is folded/minimized to its title bar. */
  isMinimized: boolean
  /** Whether the floating window stays permanently on top of the application. */
  isPinned: boolean
  /** Whether the floating window is currently hidden under DSH after clicking main app interface. */
  isFloatHidden: boolean
  /** The tab the panel is showing. */
  activeTab: SshTab
  /** Every terminal tab, in strip order. */
  terminalTabs: readonly TerminalTabRecord[]
  /** The tab the single xterm is bound to, or undefined when there is none. */
  activeTerminalTabId: string | undefined
  /**
   * Tabs shown side by side in the terminal view, in display order. The active
   * tab is always one of them; the rest were added by hand.
   */
  panes: readonly string[]
  /** Host picked in the terminal toolbar; the next tab opens on it. */
  draftAlias: string
}

/**
 * The layout's panel-navigation face: selecting the panel is the layout's
 * business, and this is the one call that asks for it (null returns the column
 * to the conversation). Optional, so a shell-less composition keeps the pure
 * state transitions testable.
 */
export interface PanelNavigationFace {
  /** Select this panel, or null to hand the column back to the conversation. */
  select(panelId: string | null): void
}

/** Controller dependencies. */
export interface PanelControllerDeps {
  /** Layout panel selection; absent keeps the controller state-only. */
  panel?: PanelNavigationFace
}

/** Byte cap for the retained screen of one tab (the host buffers 256 KiB too). */
const MAX_RETAINED_BYTES = 256 * 1024

/**
 * How many terminals may sit side by side. Beyond this the panes get too
 * narrow to read a shell, and the strip already tracks every tab.
 */
export const MAX_PANES = 4

/**
 * UTF-8 byte length of one chunk, without node's Buffer (this half is bundled
 * for the browser). Surrogate pairs count as the four bytes they encode to.
 * @param text - the output chunk.
 * @returns its UTF-8 byte length.
 */
function utf8Bytes(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

/** The panel state owner the sidebar row and the view both read. */
export class PanelController {
  private panelOpen = false
  private isFloating = false
  private isMinimized = false
  private isPinned = true
  private isFloatHidden = false
  private focusTick = 0
  private activeTab: SshTab = 'hosts'
  private terminalTabs: readonly TerminalTabRecord[] = []
  private activeTerminalTabId: string | undefined
  private panes: readonly string[] = []
  private draftAlias = ''
  private nextTerminalTabSeq = 0
  private listeners = new Set<() => void>()
  /**
   * Last screen of each tab, kept outside the snapshot: terminal output must
   * not re-render the panel on every chunk, and only the terminal view reads
   * this (when a tab has no session left to replay from).
   */
  private readonly retainedScreens = new Map<string, { chunks: string[]; bytes: number }>()
  /**
   * Sockets that outlived their view while still connecting. Their session id
   * is unknown, so they cannot be detached yet; keeping them here is what
   * prevents a host PTY with no owner.
   */
  private readonly adoptedLinks = new Map<string, { connection: TerminalConnection; intent: TerminalLinkIntent }>()
  /** Cached so getSnapshot is referentially stable between changes. */
  private snapshot: PanelControllerSnapshot = {
    panelOpen: false,
    isFloating: false,
    isMinimized: false,
    isPinned: true,
    isFloatHidden: false,
    activeTab: 'hosts',
    terminalTabs: [],
    activeTerminalTabId: undefined,
    panes: [],
    draftAlias: '',
  }

  constructor(private readonly deps: PanelControllerDeps = {}) {}

  getSnapshot(): PanelControllerSnapshot {
    return this.snapshot
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /**
   * Show the panel. The layout owns which panel the column renders, so the
   * state flip and the selection travel together; the selection is requested
   * after the snapshot flips, so a subscriber never observes "open" while the
   * shell still shows the conversation.
   */
  open(): void {
    if (this.panelOpen) return
    this.panelOpen = true
    this.commit()
    this.selectPanel(SSH_PANEL_ID)
  }

  /** Return the column to the conversation, asking the layout explicitly. */
  close(): void {
    if (!this.panelOpen) return
    this.panelOpen = false
    this.commit()
    this.selectPanel(null)
  }

  toggle(): void {
    if (this.panelOpen) this.close()
    else this.open()
  }

  /**
   * Open the panel as a floating window.
   * By default hands the center column back to the conversation so the user can
   * work with the floating panel on top of the chat view.
   */
  openFloat(): void {
    if (this.isFloating) {
      this.summonFloat()
      return
    }
    this.isFloating = true
    this.isFloatHidden = false
    this.isMinimized = false
    this.panelOpen = false
    this.commit()
    this.selectPanel(null)
  }

  /** Close the floating window. */
  closeFloat(): void {
    if (!this.isFloating) return
    this.isFloating = false
    this.isFloatHidden = false
    this.commit()
  }

  /** Set floating state explicitly. */
  setFloating(floating: boolean): void {
    if (floating) this.openFloat()
    else this.closeFloat()
  }

  /** Restore the floating window back into the center-column page. */
  dock(): void {
    this.isFloating = false
    this.isFloatHidden = false
    this.isMinimized = false
    this.open()
  }

  /** Toggle whether the floating window is folded/minimized to titlebar. */
  toggleMinimized(): void {
    this.isMinimized = !this.isMinimized
    this.commit()
  }

  /** Set whether the floating window is folded/minimized. */
  setMinimized(minimized: boolean): void {
    if (this.isMinimized === minimized) return
    this.isMinimized = minimized
    this.commit()
  }

  /** Toggle whether the floating window stays permanently on top. */
  togglePinned(): void {
    this.setPinned(!this.isPinned)
  }

  /** Set pinned (always on top) state. */
  setPinned(pinned: boolean): void {
    if (this.isPinned === pinned) return
    this.isPinned = pinned
    if (pinned) {
      this.isFloatHidden = false
    }
    this.commit()
  }

  /**
   * Hide the floating window when user clicks DSH's main interface (in unpinned mode).
   * It floats underneath DSH and is hidden until summoned again.
   */
  hideFloatUnderDsh(): void {
    if (!this.isFloating || this.isPinned || this.isFloatHidden) return
    this.isFloatHidden = true
    this.commit()
  }

  /**
   * Summon the floating window back to the front (e.g. user clicked left sidebar SSH icon).
   * Unhides the window, unfolds if minimized, and keeps the conversation in the center view.
   */
  summonFloat(): void {
    if (!this.isFloating) {
      this.openFloat()
      return
    }
    this.isFloatHidden = false
    if (this.isMinimized) this.isMinimized = false
    this.focusTick += 1
    this.commit()
    this.selectPanel(null)
  }

  /** Request focus / highlight attention to the floating window. */
  focusFloat(): void {
    this.summonFloat()
  }

  getFocusTick(): number {
    return this.focusTick
  }

  /**
   * Reflect a selection made outside this controller (the user clicked another
   * sidebar row, or the layout dropped the panel id).
   * @param panelId - the layout's current panel id, or null for the conversation.
   */
  syncPanelSelection(panelId: string | null): void {
    const open = panelId === SSH_PANEL_ID
    if (open && this.isFloating) {
      // User clicked the left sidebar SSH icon while floating: summon the window!
      this.summonFloat()
      return
    }
    if (open === this.panelOpen) return
    this.panelOpen = open
    this.commit()
  }

  /** Switch tabs, keeping every other piece of view state. */
  setActiveTab(tab: SshTab): void {
    if (this.activeTab === tab) return
    this.activeTab = tab
    this.commit()
  }

  /**
   * Hand the terminal tab a host to connect to (the hosts-tab "connect"
   * action): the tab exists before the view does, so a panel switch during the
   * handshake still shows the connecting tab and adopts its socket.
   * @param alias - the configured host alias.
   */
  requestConnect(alias: string): void {
    this.activeTab = 'terminal'
    this.openTerminalTab(alias)
  }

  /**
   * Add a terminal tab on the alias and make it the shown one. Several tabs
   * may target one alias on purpose: each owns its own host PTY.
   * @param alias - the configured host alias.
   * @returns the new tab id.
   */
  openTerminalTab(alias: string): string {
    this.nextTerminalTabSeq += 1
    const id = 'tab-' + String(this.nextTerminalTabSeq)
    this.terminalTabs = [...this.terminalTabs, { id, alias, status: 'connecting' }]
    this.activeTerminalTabId = id
    this.draftAlias = alias
    this.retainedScreens.delete(id)
    this.panes = this.paneRow(this.panes, id)
    this.commit()
    return id
  }

  /**
   * Show a tab beside the ones already displayed. The manual control behind
   * "add this connected terminal to the row"; the active tab is always a pane,
   * so calling it for that tab is a no-op.
   * @param id - the tab id.
   */
  showTerminalPane(id: string): void {
    if (this.terminalTab(id) === undefined) return
    const next = this.paneRow(this.panes, id)
    if (next.length === this.panes.length && next.every((pane, index) => pane === this.panes[index])) return
    this.panes = next
    this.commit()
  }

  /**
   * Take one tab out of the row without touching its session: it keeps
   * running in the strip, so it can be put back with `showTerminalPane`. When
   * it was the active pane, the last remaining pane takes over.
   * @param id - the tab id.
   */
  hideTerminalPane(id: string): void {
    if (!this.panes.includes(id)) return
    const next = this.panes.filter(pane => pane !== id)
    this.panes = next
    if (this.activeTerminalTabId === id) {
      const fallback = next[next.length - 1]
      this.activeTerminalTabId = fallback
      const tab = fallback === undefined ? undefined : this.terminalTab(fallback)
      if (tab !== undefined) this.draftAlias = tab.alias
    }
    this.commit()
  }

  /**
   * The pane row, with closed tabs dropped and `id` appended when missing.
   * A row that is already full gives up its oldest pane, so an explicit "show
   * me this one" is never silently ignored.
   * @param panes - the current pane row.
   * @param id - the tab to ensure, when one is given.
   */
  private paneRow(panes: readonly string[], id?: string): readonly string[] {
    const live = panes.filter(pane => this.terminalTab(pane) !== undefined)
    if (id === undefined || live.includes(id)) return live
    const next = [...live, id]
    return next.length > MAX_PANES ? next.slice(next.length - MAX_PANES) : next
  }

  /**
   * Show an existing tab and make the toolbar follow its host, so a new tab
   * opens on the host the user is looking at.
   * @param id - the tab id.
   */
  setActiveTerminalTab(id: string): void {
    if (this.activeTerminalTabId === id) return
    const tab = this.terminalTab(id)
    if (tab === undefined) return
    this.activeTerminalTabId = id
    this.draftAlias = tab.alias
    // Selecting a tab is also how a background tab is brought into the row.
    this.panes = this.paneRow(this.panes, id)
    this.commit()
  }

  /**
   * Remove one tab and forget its screen. When the shown tab closes, the
   * neighbours decide what the xterm shows next: the tab that took its place,
   * else the one before it, else nothing.
   * @param id - the tab id.
   */
  closeTerminalTab(id: string): void {
    const index = this.terminalTabs.findIndex(tab => tab.id === id)
    this.retainedScreens.delete(id)
    // A still-connecting socket was adopted, not detached, and the tab is going
    // away: its session must end rather than be left without an owner. The
    // intent is retargeted in the live entry instead of being forgotten, because
    // forgetting it leaves the old detach handler in charge of the ready frame.
    const adopted = this.adoptedLinks.get(id)
    if (adopted !== undefined) {
      if (this.terminalTab(id)?.sessionId) {
        this.adoptedLinks.delete(id)
        adopted.connection.close()
      } else adopted.intent = 'close'
    }
    if (index < 0) return
    const wasActive = this.activeTerminalTabId === id
    this.terminalTabs = this.terminalTabs.filter(tab => tab.id !== id)
    this.panes = this.panes.filter(pane => pane !== id)
    if (wasActive) {
      const neighbour = this.terminalTabs[index] ?? this.terminalTabs[index - 1]
      this.activeTerminalTabId = neighbour?.id
      if (neighbour !== undefined) {
        this.draftAlias = neighbour.alias
        this.panes = this.paneRow(this.panes, neighbour.id)
      }
    }
    this.commit()
  }

  /** The tab record with this id, or undefined when it no longer exists. */
  terminalTab(id: string): TerminalTabRecord | undefined {
    return this.terminalTabs.find(tab => tab.id === id)
  }

  /**
   * Apply a partial update to one tab; a tab that was closed in the meantime
   * is left alone rather than resurrected.
   * @param id - the tab id.
   * @param patch - the fields to change.
   */
  patchTerminalTab(id: string, patch: Partial<TerminalTabPatch>): void {
    let found = false
    const next = this.terminalTabs.map(tab => {
      if (tab.id !== id) return tab
      found = true
      return { ...tab, ...patch }
    })
    if (!found) return
    this.terminalTabs = next
    this.commit()
  }

  /**
   * Record the host session of a ready tab and clear the challenge it carried.
   * @param id - the tab id.
   * @param sessionId - the id the host reported on its ready frame.
   */
  readyTerminalTab(id: string, sessionId: string): void {
    this.patchTerminalTab(id, {
      status: 'connected',
      sessionId,
      detail: undefined,
      closeError: undefined,
      authPrompt: undefined,
      authAnswers: undefined,
    })
  }

  /**
   * The remote shell ended: the tab keeps its screen and its place, and the
   * dead session id is dropped so nothing tries to reattach to it.
   * @param id - the tab id.
   * @param detail - why it ended, when the transport said.
   */
  exitTerminalTab(id: string, detail?: string): void {
    // The close failure belonged to a session that no longer exists: keeping it
    // would leave a tab that keeps reporting a close it already got.
    this.patchTerminalTab(id, {
      status: 'exited',
      sessionId: undefined,
      detail,
      authPrompt: undefined,
      authAnswers: undefined,
      closeError: undefined,
    })
  }

  /**
   * The connection failed. The tab stays with the reason so the user can read
   * it and close the tab themselves.
   * @param id - the tab id.
   * @param detail - the failure text.
   */
  failTerminalTab(id: string, detail: string): void {
    this.patchTerminalTab(id, {
      status: 'error',
      sessionId: undefined,
      detail,
      authPrompt: undefined,
      authAnswers: undefined,
      closeError: undefined,
    })
  }

  /**
   * A background close never reached the host. The tab keeps its live session
   * id (so a retry can still end it) and says so instead of vanishing.
   * @param id - the tab id.
   * @param reason - the reason code shown by the view.
   */
  markTerminalCloseFailed(id: string, reason: string): void {
    this.patchTerminalTab(id, { closeError: reason })
  }

  /**
   * Store the keyboard-interactive challenge this tab has to answer, with a
   * blank answer of this challenge's own length. A prompt on another tab never
   * touches this record, which is what keeps two challenges from sharing input.
   * @param id - the tab id.
   * @param prompt - the challenge the host asked for.
   */
  setTerminalAuthPrompt(id: string, prompt: TerminalAuthPrompt): void {
    this.patchTerminalTab(id, { authPrompt: prompt, authAnswers: prompt.prompts.map(() => '') })
  }

  /**
   * Record one character typed for this tab's challenge.
   * @param id - the tab id.
   * @param index - which prompt of the challenge.
   * @param value - the field's current text.
   */
  setTerminalAuthAnswer(id: string, index: number, value: string): void {
    const tab = this.terminalTab(id)
    if (tab === undefined || tab.authPrompt === undefined) return
    const answers = [...(tab.authAnswers ?? tab.authPrompt.prompts.map(() => ''))]
    answers[index] = value
    this.patchTerminalTab(id, { authAnswers: answers })
  }

  /** Drop the challenge once it was answered, cancelled, or could not apply. */
  clearTerminalAuthPrompt(id: string): void {
    if (this.terminalTab(id)?.authPrompt === undefined) return
    this.patchTerminalTab(id, { authPrompt: undefined, authAnswers: undefined })
  }

  /** Choose the alias the next terminal tab opens on. */
  setDraftAlias(alias: string): void {
    if (this.draftAlias === alias) return
    this.draftAlias = alias
    this.commit()
  }

  /** Append one output chunk to the retained screen of a tab. */
  appendTerminalOutput(id: string, chunk: string): void {
    const screen = this.retainedScreens.get(id) ?? { chunks: [], bytes: 0 }
    screen.chunks.push(chunk)
    screen.bytes += utf8Bytes(chunk)
    while (screen.bytes > MAX_RETAINED_BYTES && screen.chunks.length > 1) {
      const dropped = screen.chunks.shift() ?? ''
      screen.bytes -= utf8Bytes(dropped)
    }
    this.retainedScreens.set(id, screen)
  }

  /** The retained screen of a tab, concatenated for a redraw. */
  readTerminalOutput(id: string): string {
    return (this.retainedScreens.get(id)?.chunks ?? []).join('')
  }

  /** Forget the retained screen (a fresh replay from the host replaces it). */
  clearTerminalOutput(id: string): void {
    this.retainedScreens.delete(id)
  }

  /**
   * Own the live socket while its pane is hidden. Detach from the view only;
   * the host's orphan timeout must not run while this tab still owns the PTY.
   * @param tabId - the tab the socket belongs to.
   * @param connection - the live connection.
   * @param intent - what to do once the session id arrives.
   */
  adoptTerminalLink(tabId: string, connection: TerminalConnection, intent: TerminalLinkIntent): void {
    const entry = { connection, intent }
    this.adoptedLinks.set(tabId, entry)
    // Output that arrives while no view is bound still belongs to the tab, so it
    // goes into the retained screen: reclaiming the socket then replays the
    // whole adopt window instead of showing a gap. A tab that was closed in the
    // meantime stays closed — appending would recreate its retained entry and
    // hand a deleted tab a screen again.
    connection.onOutput = (data) => {
      if (this.terminalTab(tabId) === undefined) return
      this.appendTerminalOutput(tabId, data)
    }
    connection.onAuthPrompt = (name, instructions, prompts) => {
      if (this.terminalTab(tabId) === undefined) return
      this.setTerminalAuthPrompt(tabId, { name, instructions, prompts })
    }
    connection.onReady = (sessionId) => {
      // The intent is read now, not when the socket was adopted: closing the tab
      // while it connects retargets the entry to `close`, and a detach here
      // would leave a host PTY nobody owns.
      if (entry.intent === 'close') {
        this.adoptedLinks.delete(tabId)
        connection.close()
        return
      }
      this.readyTerminalTab(tabId, sessionId)
    }
    connection.onExit = (_code, error) => {
      this.adoptedLinks.delete(tabId)
      if (this.terminalTab(tabId)?.status === 'connected') this.exitTerminalTab(tabId, error)
      else this.failTerminalTab(tabId, error ?? 'connection closed')
    }
  }

  /**
   * Take an adopted socket back when its tab is shown again, so the host never
   * opens a second PTY for the same tab.
   * @param tabId - the tab id.
   * @returns the connection, or undefined when nothing was adopted.
   */
  reclaimTerminalLink(tabId: string): TerminalConnection | undefined {
    const adopted = this.adoptedLinks.get(tabId)
    if (adopted === undefined) return undefined
    // A close intent is already on its way out; leave it to finish.
    if (adopted.intent === 'close') return undefined
    this.adoptedLinks.delete(tabId)
    adopted.connection.onReady = undefined
    adopted.connection.onExit = undefined
    adopted.connection.onAuthPrompt = undefined
    // onOutput stays: the view replaces it when it binds, and keeping it until
    // then means no chunk is lost between reclaim and bind.
    return adopted.connection
  }

  disposeLinks(): void {
    for (const { connection } of this.adoptedLinks.values()) connection.detach()
    this.adoptedLinks.clear()
  }

  private commit(): void {
    this.snapshot = {
      panelOpen: this.panelOpen,
      isFloating: this.isFloating,
      isMinimized: this.isMinimized,
      isPinned: this.isPinned,
      isFloatHidden: this.isFloatHidden,
      activeTab: this.activeTab,
      terminalTabs: this.terminalTabs,
      activeTerminalTabId: this.activeTerminalTabId,
      panes: this.panes,
      draftAlias: this.draftAlias,
    }
    for (const fn of [...this.listeners]) fn()
  }

  /** Ask the layout to select a panel; a shell without the face is a no-op. */
  private selectPanel(panelId: string | null): void {
    try {
      this.deps.panel?.select(panelId)
    } catch {
      // The layout service throws by contract before its root entry mounts;
      // the state flip above already stands and the next selection retries.
    }
  }
}
