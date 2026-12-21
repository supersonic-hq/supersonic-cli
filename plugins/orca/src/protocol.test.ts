import { describe, expect, it } from 'vitest'
import {
  DismissAlertInputSchema,
  DocumentUpdatedEventSchema,
  FocusHumanGatesEventSchema,
  LaunchTaskInputSchema,
  OpenWebInSchema,
  OpenWebInputSchema,
  OpenWebResultSchema,
  OpenWorkspaceInputSchema,
  OrcaAgentStateSchema,
  ReadDocumentInputSchema,
  ReadDocumentResultSchema,
  ResumeRoleInputSchema,
  SidebarTabSchema,
  SwitchTabEventSchema,
  ToggleRunnerInputSchema,
  parseActionResult,
  parseDocumentUpdatedEvent,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseReadDocumentResult,
  parseSidebarState,
  parseSwitchTabEvent,
} from './protocol'

describe('Orca panel <-> worker protocol', () => {
  it('validates real Orca agent states and rejects invented ones', () => {
    expect(OrcaAgentStateSchema.parse('idle')).toBe('idle')
    expect(OrcaAgentStateSchema.parse('working')).toBe('working')
    expect(OrcaAgentStateSchema.parse('blocked')).toBe('blocked')
    expect(OrcaAgentStateSchema.parse('waiting')).toBe('waiting')
    expect(OrcaAgentStateSchema.parse('done')).toBe('done')
    expect(() => OrcaAgentStateSchema.parse('crashed')).toThrow()
  })

  it('validates panel request inputs and worker payloads', () => {
    expect(LaunchTaskInputSchema.parse({ taskId: 'task-1', agent: 'claude' }).taskId).toBe('task-1')
    expect(ToggleRunnerInputSchema.parse({ enabled: true }).enabled).toBe(true)
    expect(ResumeRoleInputSchema.parse({ role: 'developer' }).role).toBe('developer')
    expect(OpenWorkspaceInputSchema.parse({ workspaceId: 'ws-1' }).workspaceId).toBe('ws-1')
    expect(OpenWebInSchema.parse('embedded')).toBe('embedded')
    expect(OpenWebInSchema.parse('external')).toBe('external')
    expect(() => OpenWebInSchema.parse('iframe')).toThrow()
    expect(OpenWebInputSchema.parse({ url: 'https://gosupersonic.sh/projects' }).url).toBe(
      'https://gosupersonic.sh/projects',
    )
    expect(OpenWebInputSchema.parse({ url: null }).url).toBeNull()
    expect(OpenWebInputSchema.parse({}).url).toBeUndefined()
    expect(
      OpenWebResultSchema.parse({
        ok: true,
        opened: true,
        method: 'orca',
        url: 'https://gosupersonic.sh/projects',
        message: 'Opened in Orca browser',
        fallbackReason: null,
      }).method,
    ).toBe('orca')
    expect(
      parseOpenWebResult({
        ok: false,
        opened: false,
        method: 'external_required',
        url: 'https://gosupersonic.sh/projects',
        message: 'Fallback',
        fallbackReason: 'ENOENT',
      })?.method,
    ).toBe('external_required')
    expect(parseOpenWebResult({ invalid: true })).toBeNull()
    expect(DismissAlertInputSchema.parse({ alertId: 'alert-1' }).alertId).toBe('alert-1')

    expect(parseActionResult({ ok: true, message: 'Launched ENG-1' })).toEqual({
      ok: true,
      message: 'Launched ENG-1',
    })
    expect(parseActionResult({ ok: 'yes' })).toBeNull()
    expect(
      FocusHumanGatesEventSchema.parse({ count: 2, taskKeys: ['ENG-170', 'ENG-171'] }),
    ).toEqual({
      count: 2,
      taskKeys: ['ENG-170', 'ENG-171'],
    })
    expect(parseFocusHumanGatesEvent({ count: 1, taskKeys: ['ENG-170'] })).toEqual({
      count: 1,
      taskKeys: ['ENG-170'],
    })
    expect(parseFocusHumanGatesEvent({ count: -1 })).toBeNull()

    const state = parseSidebarState({
      loading: false,
      connectionMode: 'stream',
      serverUrl: 'https://gosupersonic.sh',
      projectId: 'proj-1',
      boardId: 'board-1',
      focusedWorkspaceId: 'ws-1',
      focusedWorkspaceHostId: 'local',
      snapshot: null,
      humanGated: [],
      workspaceBindings: [],
      runner: { enabled: false, activeCount: 0, pausedRoles: [] },
      alerts: [],
      errorMessage: null,
      lastUpdatedAt: '2026-12-20T15:00:00.000Z',
    })
    expect(state?.connectionMode).toBe('stream')
    expect(state?.openWebIn).toBe('embedded')
    expect(state?.docs).toEqual({ pages: [], loaded: false, loading: false, error: null })
    expect(state?.calendar).toEqual({ events: [], loaded: false, loading: false, error: null })
    expect(parseSidebarState({ invalid: true })).toBeNull()

    expect(SidebarTabSchema.parse('board')).toBe('board')
    expect(SidebarTabSchema.parse('docs')).toBe('docs')
    expect(SidebarTabSchema.parse('calendar')).toBe('calendar')
    expect(() => SidebarTabSchema.parse('unknown')).toThrow()

    expect(ReadDocumentInputSchema.parse({ documentId: 'doc-1' }).documentId).toBe('doc-1')
    expect(
      ReadDocumentResultSchema.parse({
        ok: true,
        document: { id: 'doc-1', title: 'Spec', revision: 3, markdown: '# Spec' },
        message: null,
      }).document?.revision,
    ).toBe(3)
    expect(
      parseReadDocumentResult({
        ok: false,
        document: null,
        message: 'Not found',
      })?.ok,
    ).toBe(false)
    expect(parseReadDocumentResult({ invalid: true })).toBeNull()

    expect(SwitchTabEventSchema.parse({ tab: 'docs', documentId: 'doc-1' })).toEqual({
      tab: 'docs',
      documentId: 'doc-1',
    })
    expect(parseSwitchTabEvent({ tab: 'calendar' })?.tab).toBe('calendar')
    expect(parseSwitchTabEvent({ tab: 'bad' })).toBeNull()

    expect(DocumentUpdatedEventSchema.parse({ documentId: 'doc-1' })).toEqual({
      documentId: 'doc-1',
    })
    expect(parseDocumentUpdatedEvent({ documentId: null })).toEqual({ documentId: null })
    expect(parseDocumentUpdatedEvent({ documentId: 42 })).toBeNull()
  })
})
