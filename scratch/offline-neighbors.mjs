// Only the OS neighbour readers are replaced. Never contact LAN hosts in CI.
import { registerHooks } from 'node:module'
const v4 = new URL('../src/mac/neighbor.ts', import.meta.url).href
const v6 = new URL('../src/mac/neighbor6.ts', import.meta.url).href
registerHooks({
  load(url, context, next) {
    if (url === v4) return { shortCircuit: true, format: 'module', source: `
      export const describe = String
      export async function readNeighborTable() {
        const mac = '20:bd:1d:28:be:d2', ip = globalThis.fixtureNeighbor ?? '192.168.0.195'
        return { byMac: new Map([[mac, [ip]]]), byIp: new Map([[ip, mac]]) }
      }` }
    if (url === v6) return { shortCircuit: true, format: 'module', source: `
      export async function readNeighborTable6() { return { byMac: new Map() } }` }
    return next(url, context)
  },
})
