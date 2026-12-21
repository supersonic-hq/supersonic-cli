import { describe, expect, it } from 'vitest'
import {
  DismissAlertInputSchema,
  FocusHumanGatesEventSchema,
  LaunchTaskInputSchema,
  OpenWebInSchema,
  OpenWebInputSchema,
  OpenWebResultSchema,
  OpenWorkspaceInputSchema,
  OrcaAgentStateSchema,
  ResumeRoleInputSchema,
  ToggleRunnerInputSchema,
  parseActionResult,
  parseFocusHumanGatesEvent,
  parseOpenWebResult,
  parseSidebarState,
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
    expect(parseSidebarState({ invalid: true })).toBeNull()
  })
})
