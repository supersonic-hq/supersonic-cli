import type { OrcaFrameApi } from 'orca/frame'
import type { HostCallArgs, HostMethodFor, HostResult, JsonValue } from 'orca/host'
import { describe, expect, it, vi } from 'vitest'
import { bootstrapSidebar, createOrcaFrameClient, resolveSidebarClient } from './sidebar-entry'
import { createLoadingSidebarState, type SidebarRootElement } from './sidebar-view'

function stubFrameHostCall<M extends HostMethodFor<'panel' | 'editor'>>(
  _method: M,
  ..._args: HostCallArgs<M>
): Promise<HostResult<M>> {
  return Promise.resolve({ opened: true })
}

function emptySettingsGet(): Promise<Record<string, JsonValue>>
function emptySettingsGet(key: string): Promise<JsonValue | undefined>
function emptySettingsGet(
  key?: string,
): Promise<Record<string, JsonValue> | JsonValue | undefined> {
  return Promise.resolve(key === undefined ? {} : undefined)
}

function createFakeOrcaFrame(): {
  frame: OrcaFrameApi
  requests: Array<{ name: string; input: unknown }>
  openedUrls: string[]
} {
  const requests: Array<{ name: string; input: unknown }> = []
  const openedUrls: string[] = []

  function pluginRequest(name: string, input?: unknown): Promise<unknown> {
    requests.push({ name, input })
    if (
      name === 'supersonic.getState' ||
      name === 'supersonic.refreshBoard' ||
      name === 'supersonic.getDocs' ||
      name === 'supersonic.getCalendar'
    ) {
      return Promise.resolve(createLoadingSidebarState())
    }
    if (name === 'supersonic.readDocument') {
      return Promise.resolve({
        ok: true,
        document: { id: 'doc-1', title: 'Architecture', revision: 2, markdown: '# Arch' },
        message: null,
      })
    }
    if (name === 'supersonic.openWeb') {
      return Promise.resolve({
        ok: true,
        opened: true,
        method: 'orca',
        url: 'https://gosupersonic.sh/projects',
        message: 'Opened in Orca browser: https://gosupersonic.sh/projects',
        fallbackReason: null,
      })
    }
    return Promise.resolve({ ok: true, message: 'ok' })
  }

  const frame: OrcaFrameApi = {
    api: { major: 1, minor: 10 },
    locale: 'en-US',
    host: {
      call: stubFrameHostCall,
      has: vi.fn(() => true),
    },
    on: vi.fn(() => ({ dispose: vi.fn() })),
    plugin: {
      // @ts-expect-error -- overloaded test stub matches PluginBridgeApi['request'] at runtime
      request: pluginRequest,
      on: vi.fn(() => ({ dispose: vi.fn() })),
    },
    storage: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      keys: vi.fn(async () => []),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    },
    settings: {
      get: emptySettingsGet,
      set: vi.fn(async () => undefined),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
    },
    secrets: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    },
    shell: {
      openExternal: vi.fn(async (url: string) => {
        openedUrls.push(url)
        return { opened: true }
      }),
    },
  }

  return { frame, requests, openedUrls }
}

describe('Orca sidebar browser entrypoint (real window.orca frame API)', () => {
  it('wraps window.orca.plugin.request, window.orca.plugin.on, and window.orca.shell.openExternal', async () => {
    const { frame, requests, openedUrls } = createFakeOrcaFrame()
    const client = createOrcaFrameClient(frame)

    await client.getState()
    await client.getDocs()
    const docRes = await client.readDocument({ documentId: 'doc-1' })
    await client.getCalendar()
    await client.launchTask({ taskId: 'task-1', agent: 'claude', inPlace: false })
    const webRes = await client.openWeb({ url: 'https://gosupersonic.sh/projects' })
    const opened = await client.openExternal('https://gosupersonic.sh/projects/p')
    const unsubFocus = client.onFocusHumanGates?.(() => undefined)
    const unsubTab = client.onSwitchTab?.(() => undefined)
    const unsubDocUpdated = client.onDocumentUpdated?.(() => undefined)
    unsubFocus?.()
    unsubTab?.()
    unsubDocUpdated?.()

    expect(requests.map((r) => r.name)).toEqual([
      'supersonic.getState',
      'supersonic.getDocs',
      'supersonic.readDocument',
      'supersonic.getCalendar',
      'supersonic.launchTask',
      'supersonic.openWeb',
    ])
    expect(docRes.document?.title).toBe('Architecture')
    expect(webRes.opened).toBe(true)
    expect(opened).toEqual({ opened: true })
    expect(openedUrls).toEqual(['https://gosupersonic.sh/projects/p'])
  })

  it('bootstraps sidebar panel against window.orca and falls back safely when absent', async () => {
    const { frame, requests } = createFakeOrcaFrame()
    const root: SidebarRootElement = {
      innerHTML: '',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }

    const mounted = bootstrapSidebar(root, {
      orca: frame,
      supersonicInitialState: createLoadingSidebarState(),
    })
    await Promise.resolve()

    expect(requests[0]?.name).toBe('supersonic.getState')
    expect(root.innerHTML).toContain('Connecting')
    mounted.destroy()

    const fallback = resolveSidebarClient({})
    expect(await fallback.openWeb({ url: 'https://gosupersonic.sh/projects' })).toMatchObject({
      ok: false,
      opened: false,
      method: 'external_required',
      url: 'https://gosupersonic.sh/projects',
    })
    expect(await fallback.openExternal('https://gosupersonic.sh')).toEqual({
      opened: false,
      reason: 'consent-unavailable',
    })
  })
})
