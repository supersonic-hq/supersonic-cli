import { describe, expect, it } from 'vitest'
import {
  SidebarStateSchema,
  parseSidebarMessage,
  parseWorkerMessage,
  type SidebarState,
} from './protocol'

const sampleState: SidebarState = {
  loading: false,
  connectionMode: 'stream',
  serverUrl: 'https://gosupersonic.sh',
  projectId: '11111111-1111-4111-8111-111111111111',
  boardId: '22222222-2222-4222-8222-222222222222',
  snapshot: {
    board: {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Engineering',
      key: 'ENG',
      roles: ['developer', 'reviewer'],
      stage_order: ['Ready', 'In progress', 'Done'],
      statuses: {
        Ready: { kind: 'claimable', role: 'developer' },
        'In progress': { kind: 'working', role: 'developer' },
        Done: { kind: 'completed', role: null },
      },
    },
    tasks: [],
  },
  humanGated: [],
  worktreeBindings: [],
  runner: {
    enabled: false,
    activeCount: 0,
    pausedRoles: [],
  },
  alerts: [],
  errorMessage: null,
  lastUpdatedAt: '2026-12-20T08:00:00.000Z',
}

describe('Orca sidebar/worker protocol', () => {
  it('validates worker-to-sidebar snapshot and action messages', () => {
    expect(SidebarStateSchema.parse(sampleState).connectionMode).toBe('stream')

    const parsedSnapshot = parseWorkerMessage({
      type: 'state:snapshot',
      payload: sampleState,
    })
    expect(parsedSnapshot?.type).toBe('state:snapshot')

    const parsedAction = parseWorkerMessage({
      type: 'action:result',
      payload: { ok: true, message: 'Launched ENG-135' },
    })
    expect(parsedAction?.type).toBe('action:result')

    expect(parseWorkerMessage({ type: 'unknown' })).toBeNull()
  })

  it('validates sidebar-to-worker command messages and rejects malformed payloads', () => {
    expect(parseSidebarMessage({ type: 'sidebar:ready' })?.type).toBe('sidebar:ready')
    expect(
      parseSidebarMessage({
        type: 'task:launch',
        payload: { taskId: 'task-1', agent: 'claude' },
      })?.type,
    ).toBe('task:launch')
    expect(
      parseSidebarMessage({
        type: 'task:open_link',
        payload: { taskId: 'task-1', url: 'https://gosupersonic.sh/projects/p/boards/b/tasks/t' },
      })?.type,
    ).toBe('task:open_link')
    expect(
      parseSidebarMessage({
        type: 'runner:toggle',
        payload: { enabled: true },
      })?.type,
    ).toBe('runner:toggle')

    expect(
      parseSidebarMessage({
        type: 'task:open_link',
        payload: { taskId: 'task-1', url: 'not-a-url' },
      }),
    ).toBeNull()
    expect(parseSidebarMessage(null)).toBeNull()
  })
})
