import type { OrcaFrameApi } from 'orca/frame'
import type { SidebarState } from './protocol'
import {
  createLoadingSidebarState,
  mountSidebarPanel,
  type MountedSidebar,
  type SidebarPanelClient,
  type SidebarRootElement,
} from './sidebar-view'

export interface OrcaPanelWindow {
  readonly orca?: OrcaFrameApi
  readonly supersonicInitialState?: SidebarState
}

export function createOrcaFrameClient(frame: OrcaFrameApi): SidebarPanelClient {
  return {
    getState: () => frame.plugin.request('supersonic.getState'),
    refreshBoard: () => frame.plugin.request('supersonic.refreshBoard'),
    getDocs: () => frame.plugin.request('supersonic.getDocs'),
    readDocument: (input) => frame.plugin.request('supersonic.readDocument', input),
    getCalendar: () => frame.plugin.request('supersonic.getCalendar'),
    launchTask: (input) => frame.plugin.request('supersonic.launchTask', input),
    toggleRunner: (input) => frame.plugin.request('supersonic.toggleRunner', input),
    resumeRole: (input) => frame.plugin.request('supersonic.resumeRole', input),
    openWorkspace: (input) => frame.plugin.request('supersonic.openWorkspace', input),
    openWeb: (input) => frame.plugin.request('supersonic.openWeb', input),
    dismissAlert: (input) => frame.plugin.request('supersonic.dismissAlert', input),
    openExternal: async (url) => {
      if (frame.shell) {
        return frame.shell.openExternal(url)
      }
      if (frame.host.has('shell.openExternal')) {
        return frame.host.call('shell.openExternal', { url })
      }
      return { opened: false, reason: 'consent-unavailable' }
    },
    onStateChanged: (listener) => {
      const sub = frame.plugin.on('supersonic.stateChanged', listener)
      return () => sub.dispose()
    },
    onActionResult: (listener) => {
      const sub = frame.plugin.on('supersonic.actionResult', listener)
      return () => sub.dispose()
    },
    onFocusHumanGates: (listener) => {
      const sub = frame.plugin.on('supersonic.focusHumanGates', listener)
      return () => sub.dispose()
    },
    onSwitchTab: (listener) => {
      const sub = frame.plugin.on('supersonic.switchTab', listener)
      return () => sub.dispose()
    },
    onDocumentUpdated: (listener) => {
      const sub = frame.plugin.on('supersonic.documentUpdated', listener)
      return () => sub.dispose()
    },
    onThemeChanged: (listener) => {
      const sub = frame.on('theme', ({ colorScheme }) => listener(colorScheme))
      return () => sub.dispose()
    },
  }
}

export function resolveSidebarClient(win: OrcaPanelWindow): SidebarPanelClient {
  if (win.orca) {
    return createOrcaFrameClient(win.orca)
  }
  const fallbackState = win.supersonicInitialState ?? createLoadingSidebarState()
  return {
    getState: () => Promise.resolve(fallbackState),
    refreshBoard: () => Promise.resolve(fallbackState),
    getDocs: () => Promise.resolve(fallbackState),
    readDocument: () =>
      Promise.resolve({ ok: false, document: null, message: 'Orca frame API unavailable.' }),
    getCalendar: () => Promise.resolve(fallbackState),
    launchTask: () => Promise.resolve({ ok: false, message: 'Orca frame API unavailable.' }),
    toggleRunner: () => Promise.resolve({ ok: false, message: 'Orca frame API unavailable.' }),
    resumeRole: () => Promise.resolve({ ok: false, message: 'Orca frame API unavailable.' }),
    openWorkspace: () => Promise.resolve({ ok: false, message: 'Orca frame API unavailable.' }),
    openWeb: (input) =>
      Promise.resolve({
        ok: false,
        opened: false,
        method: 'external_required',
        url: input.url ?? 'https://gosupersonic.sh/projects',
        message: 'Orca frame API unavailable.',
        fallbackReason: 'Orca frame API unavailable',
      }),
    dismissAlert: () => Promise.resolve(fallbackState),
    openExternal: () => Promise.resolve({ opened: false, reason: 'consent-unavailable' }),
    onStateChanged: () => () => undefined,
    onActionResult: () => () => undefined,
  }
}

export function bootstrapSidebar(root: SidebarRootElement, win: OrcaPanelWindow): MountedSidebar {
  const client = resolveSidebarClient(win)
  const initialState = win.supersonicInitialState ?? createLoadingSidebarState()
  return mountSidebarPanel(root, client, initialState)
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const container = document.getElementById('supersonic-sidebar-root')
  if (container) {
    bootstrapSidebar(container, window)
  }
}
