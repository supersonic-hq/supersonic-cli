import { describe, expect, it } from 'vitest'
import { bootstrapSidebar, resolveSidebarBridge, type OrcaWebviewWindow } from './sidebar-entry'
import {
  createLoadingSidebarState,
  type SidebarBridge,
  type SidebarRootElement,
} from './sidebar-view'

describe('Orca sidebar browser entrypoint', () => {
  it('prefers window.orca.api and falls back cleanly when absent', () => {
    const sent: unknown[] = []
    const apiBridge: SidebarBridge = {
      send: (m) => sent.push(m),
      onMessage: () => () => undefined,
    }

    expect(resolveSidebarBridge({ orca: { api: apiBridge } })).toBe(apiBridge)
    expect(resolveSidebarBridge({ supersonicOrcaBridge: apiBridge })).toBe(apiBridge)

    const fallback = resolveSidebarBridge({})
    expect(() => fallback.send({ type: 'sidebar:ready' })).not.toThrow()
    expect(typeof fallback.onMessage(() => undefined)).toBe('function')
  })

  it('bootstraps sidebar panel onto the target root element', () => {
    const sent: unknown[] = []
    const root: SidebarRootElement = {
      innerHTML: '',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }

    const win: OrcaWebviewWindow = {
      orca: {
        api: {
          send: (m) => sent.push(m),
          onMessage: () => () => undefined,
        },
      },
      supersonicInitialState: createLoadingSidebarState(),
    }

    const mounted = bootstrapSidebar(root, win)
    expect(sent).toEqual([{ type: 'sidebar:ready' }])
    expect(root.innerHTML).toContain('Connecting')
    mounted.destroy()
  })
})
