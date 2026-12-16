import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PanelController } from '../src/client/panel/controller.ts'
import { SshEngine } from '../src/engine.ts'
import { TerminalSessionRegistry } from '../src/engine/terminal-sessions.ts'
import { HostStore } from '../src/store.ts'
import { BrowserPresence } from '../src/client/presence.ts'
import type { TerminalConnection } from '../src/client/api.ts'

function tab() {
  const c = new PanelController()
  const id = c.openTerminalTab('demo')
  const events: string[] = []
  const link = { close: () => events.push('close'), detach: () => events.push('detach') } as unknown as TerminalConnection
  c.adoptTerminalLink(id, link, 'detach')
  return {c,id,events,link}
}
test('host card distinguishes configured fallback without exposing the password', () => {
  const entry = {alias:'demo',tags:[],proxyJump:[],auth:{kind:'key',password:'fake-only'}}
  const summary = new HostStore().summarize(entry as never)
  assert.equal(summary.hasFallbackPassword,true)
  assert.ok(!JSON.stringify(summary).includes('fake-only'))
})
test('terminal counts include only live shells for this alias', async () => {
  const shell = {close(){},resume(){},onExit:undefined as undefined|((code:number)=>void)}
  const reg = new TerminalSessionRegistry({openShell:async()=>shell as never})
  try {
    await reg.open(new EventEmitter() as never,'demo',{cols:80,rows:24})
    assert.equal(reg.liveCount('demo'),1)
    assert.equal(reg.liveCount('other'),0)
    shell.onExit?.(0)
    assert.equal(reg.liveCount('demo'),0)
  } finally {reg.dispose()}
})
test('cancelled navigation must not report a client exit', async () => {
  const events:string[]=[]
  const win = new EventTarget()
  Object.assign(globalThis,{window:win})
  const p = new BrowserPresence({presence:async (_:string,a:string)=>{events.push(a);return {enabled:false}}} as never)
  try {
    p.start(); win.dispatchEvent(new Event('beforeunload'))
    assert.deepEqual(events,['open'])
    win.dispatchEvent(new Event('pagehide'))
    assert.deepEqual(events,['open','close'])
  } finally {p.dispose(); Reflect.deleteProperty(globalThis,'window')}
})
test('hidden tab owns its live socket even when ready arrives late', () => {
  const {c,id,events,link} = tab()
  link.onReady?.('s','demo')
  link.onOutput?.('continued')
  assert.deepEqual(events, [])
  assert.equal(c.readTerminalOutput(id),'continued')
  assert.equal(c.reclaimTerminalLink(id),link)
  assert.equal(c.reclaimTerminalLink(id),undefined)
})
test('closing a hidden connected tab releases its socket', () => {
  const {c,id,events,link} = tab()
  link.onReady?.('s','demo'); c.closeTerminalTab(id)
  assert.deepEqual(events,['close'])
})
test('close during connect ends a late shell', () => {
  const {c,id,events,link} = tab()
  c.closeTerminalTab(id); link.onReady?.('s','demo')
  assert.deepEqual(events,['close'])
  assert.equal(c.terminalTab(id),undefined)
})
function pool() {
  let reconnects = 0
  const e = new SshEngine({find(){ reconnects++; return undefined }} as never)
  const r = {client:{end(){}},hops:[], idleAt:0, pinned:false, broken:false, inFlight:0}
  e.pool.set('demo',r as never)
  return {e,r,reconnects:()=>reconnects}
}
test('last pane cannot kill a transfer or tunnel', () => {
  const {e,r} = pool()
  try {
    r.inFlight=1; e.dropIdleAlias('demo'); assert.ok(e.pool.has('demo'))
    r.inFlight=0; r.pinned=true; e.dropIdleAlias('demo'); assert.ok(e.pool.has('demo'))
    r.pinned=false; e.dropIdleAlias('demo'); assert.equal(e.pool.size,0)
  } finally { e.dispose() }
})
test('lost exit status does not reconnect to replay a submitted command', async () => {
  const {e,r,reconnects} = pool()
  Object.assign(r.client,{exec(_cmd:string,cb:Function){
    const stream = Object.assign(new EventEmitter(),{stderr:new EventEmitter()})
    cb(undefined,stream); r.broken=true; stream.emit('close',null)
  }})
  try {
    await assert.rejects(e.exec('demo','fixture'),/outcome unknown/)
    assert.equal(reconnects(),0)
  } finally { e.dispose() }
})
