import { describe, expect, it } from 'vitest'
import {
  HerdrAgentStateEventSchema,
  HerdrPaneInfoSchema,
  HerdrSessionStateSchema,
  normalizeHerdrAgentState,
  resolveHerdrEnvironment,
} from './protocol'

describe('Herdr protocol schemas and environment resolution', () => {
  it('resolves HERDR_* environment variables and omits blank values', () => {
    const resolved = resolveHerdrEnvironment({
      HERDR_BIN_PATH: ' /usr/local/bin/herdr ',
      HERDR_SOCKET_PATH: '/tmp/herdr.sock',
      HERDR_SESSION_ID: 'sess-1',
      HERDR_PANE_ID: '   ',
    })

    expect(resolved).toEqual({
      binPath: '/usr/local/bin/herdr',
      socketPath: '/tmp/herdr.sock',
      sessionId: 'sess-1',
    })
  })

  it('normalizes valid Herdr agent states and rejects unknown ones', () => {
    expect(normalizeHerdrAgentState('WORKING')).toBe('working')
    expect(normalizeHerdrAgentState(' blocked ')).toBe('blocked')
    expect(normalizeHerdrAgentState('idle')).toBe('idle')
    expect(normalizeHerdrAgentState('Done')).toBe('done')
    expect(() => normalizeHerdrAgentState('paused')).toThrow(/Unsupported Herdr agent state/)
  })

  it('validates pane info, state events, and persisted session state', () => {
    const pane = HerdrPaneInfoSchema.parse({
      paneId: 'pane-1',
      title: 'ENG-134',
      cwd: '/tmp/repo/.supersonic/worktrees/ENG-134',
      state: 'working',
      placement: 'split',
      runId: 'run-123',
      taskId: 't-134',
      taskKey: 'ENG-134',
    })
    expect(pane.runId).toBe('run-123')

    const event = HerdrAgentStateEventSchema.parse({
      type: 'agent.state',
      paneId: 'pane-1',
      state: 'blocked',
      runId: 'run-123',
      reason: 'Awaiting user input',
      occurredAt: '2026-12-20T08:15:00.000Z',
    })
    expect(event.state).toBe('blocked')

    const session = HerdrSessionStateSchema.parse({
      runnerEnabled: true,
      bindings: [
        {
          paneId: 'pane-1',
          taskId: 't-134',
          taskKey: 'ENG-134',
          role: 'developer',
          runId: 'run-123',
          worktreePath: '/tmp/repo/.supersonic/worktrees/ENG-134',
          agent: 'claude-code',
          state: 'working',
          createdAt: '2026-12-20T08:10:00.000Z',
          updatedAt: '2026-12-20T08:15:00.000Z',
        },
      ],
      updatedAt: '2026-12-20T08:15:00.000Z',
    })
    expect(session.bindings).toHaveLength(1)
  })
})
