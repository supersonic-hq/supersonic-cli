import type { SidebarState } from './protocol'
import {
  createLoadingSidebarState,
  mountSidebarPanel,
  type MountedSidebar,
  type SidebarBridge,
  type SidebarRootElement,
} from './sidebar-view'

export interface OrcaWebviewWindow {
  readonly orca?: {
    readonly api?: SidebarBridge
  }
  readonly supersonicOrcaBridge?: SidebarBridge
  readonly supersonicInitialState?: SidebarState
}

declare global {
  interface Window {
    readonly orca?: {
      readonly api?: SidebarBridge
    }
    readonly supersonicOrcaBridge?: SidebarBridge
    readonly supersonicInitialState?: SidebarState
  }
}

export function resolveSidebarBridge(win: OrcaWebviewWindow): SidebarBridge {
  if (win.orca?.api) {
    return win.orca.api
  }
  if (win.supersonicOrcaBridge) {
    return win.supersonicOrcaBridge
  }
  return {
    send: () => undefined,
    onMessage: () => () => undefined,
  }
}

export function bootstrapSidebar(root: SidebarRootElement, win: OrcaWebviewWindow): MountedSidebar {
  const bridge = resolveSidebarBridge(win)
  const initialState = win.supersonicInitialState ?? createLoadingSidebarState()
  return mountSidebarPanel(root, bridge, initialState)
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const container = document.getElementById('supersonic-sidebar-root')
  if (container) {
    bootstrapSidebar(container, window)
  }
}
