import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { launchTaskFromCockpit } from './launch'

describe('tui/launch', () => {
  it('launches an agent in-place automatically for non-git directories without pre-claiming', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supersonic-launch-test-'))
    try {
      let spawnedCwd = ''
      const result = await launchTaskFromCockpit({
        repoRoot: dir,
        projectId: 'proj-1',
        boardId: 'board-1',
        task: {
          id: 'task-1',
          key: 'ENG-1',
          title: 'Write docs',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          blockers: [],
          prerequisites: [],
        },
        agent: 'claude-code',
        spawner: (spec) => {
          spawnedCwd = spec.cwd
          return {
            target: { host: 'headless', target: 'headless:4242', pid: 4242 },
            waitForExit: () => Promise.resolve({ exitCode: 0, signal: null, stderr: '' }),
          }
        },
      })

      expect(result.inPlace).toBe(true)
      expect(result.worktreePath).toBe(dir)
      expect(spawnedCwd).toBe(dir)
      expect(result.target?.pid).toBe(4242)
      expect(result.runId).toBeTruthy()
      expect(result.sessionId).toBeTruthy()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards env so Grok CLI MCP config under GROK_HOME is detected with explicit homeDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supersonic-launch-grok-home-'))
    const repoRoot = join(dir, 'repo')
    const homeDir = join(dir, 'home')
    const grokHome = join(dir, 'custom-grok-home')
    mkdirSync(repoRoot, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(grokHome, { recursive: true })
    writeFileSync(
      join(grokHome, 'config.toml'),
      '[mcp_servers.supersonic]\nurl = "https://gosupersonic.sh/mcp"\n',
      'utf8',
    )

    try {
      const result = await launchTaskFromCockpit({
        repoRoot,
        homeDir,
        env: { GROK_HOME: grokHome },
        projectId: 'proj-1',
        boardId: 'board-1',
        task: {
          id: 'task-grok',
          key: 'ENG-449',
          title: 'Grok launch test',
          status: 'Ready',
          role: 'developer',
          assignee_kind: 'role',
          blockers: [],
          prerequisites: [],
        },
        agent: 'grok',
        spawner: () => ({
          target: { host: 'headless', target: 'headless:4243', pid: 4243 },
          waitForExit: () => Promise.resolve({ exitCode: 0, signal: null, stderr: '' }),
        }),
      })

      expect(result.mcpConfigured).toBe(true)
      expect(result.mcpSetupHint).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
