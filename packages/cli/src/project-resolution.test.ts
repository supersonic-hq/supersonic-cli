import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  DEFAULT_MCP_ENDPOINT,
  McpClient,
  PROJECT_CONFIG_FILENAME,
  saveProjectConfig,
  type BoardListItem,
  type ProjectSummary,
} from '@supersonic/core'
import { createMcpHandler, createTestServer } from '@supersonic/core/testing/msw'
import {
  matchBoardByIdOrKey,
  resolveBoardSelectors,
  resolveProjectAndBoard,
} from './project-resolution'

const PROJECT_A = '11111111-1111-4111-8111-111111111111'
const PROJECT_B = '22222222-2222-4222-8222-222222222222'
const PROJECT_ARCHIVED = '33333333-3333-4333-8333-333333333333'
const PROJECT_MISSING = '44444444-4444-4444-8444-444444444444'

const BOARD_ENG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOARD_PRD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BOARD_ARCHIVED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const BOARD_MISSING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const server = createTestServer()
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-resolution-test-'))
  tempDirs.push(dir)
  return dir
}

function makeTtyPair(lines: readonly string[]): {
  input: PassThrough & { isTTY: boolean }
  output: PassThrough & { isTTY: boolean }
  readOutput: () => string
} {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true })

  let captured = ''
  output.on('data', (chunk: Buffer | string) => {
    captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })

  if (lines.length > 0) {
    input.write(`${lines.join('\n')}\n`)
  }
  input.end()

  return {
    input,
    output,
    readOutput: () => captured,
  }
}

function mockWorkspaceMcp(params: {
  projects: readonly ProjectSummary[]
  boardsByProject: Record<
    string,
    { boards: readonly BoardListItem[]; archived_boards?: readonly BoardListItem[] }
  >
}): void {
  server.use(
    createMcpHandler((body) => {
      if (body.method !== 'tools/call') {
        return {}
      }
      const name = body.params?.['name']
      const parsedArgs = z.record(z.string(), z.unknown()).safeParse(body.params?.['arguments'])
      const args = parsedArgs.success ? parsedArgs.data : {}

      if (name === 'list_projects') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ projects: params.projects }) }],
        }
      }

      if (name === 'get_project_context') {
        const rawProjectId = args['project_id']
        const projectId = typeof rawProjectId === 'string' ? rawProjectId : ''
        const entry = params.boardsByProject[projectId] ?? { boards: [], archived_boards: [] }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                project_id: projectId,
                boards: entry.boards,
                ...(entry.archived_boards ? { archived_boards: entry.archived_boards } : {}),
              }),
            },
          ],
        }
      }

      return {}
    }),
  )
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  server.resetHandlers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

afterAll(() => {
  server.close()
})

describe('resolveProjectAndBoard', () => {
  it('infers a sole active project and sole active board when omitted (ignoring archived entries)', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_ARCHIVED, name: 'Old Project', archived: true },
      ],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG', archived: false }],
          archived_boards: [{ id: BOARD_ARCHIVED, name: 'Legacy', key: 'LEG', archived: true }],
        },
      },
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const resolved = await resolveProjectAndBoard({
      client,
      cwd,
      interactive: false,
      jsonMode: false,
    })

    expect(resolved).toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_ENG,
      projectSource: 'inferred',
      projectName: 'Supersonic',
      boardName: 'Engineering',
      boardKey: 'ENG',
    })
  })

  it('refuses multiple active projects in non-TTY and --json modes with names, IDs, and instructions', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_B, name: 'Marketing' },
      ],
      boardsByProject: {},
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: false,
        jsonMode: false,
      }),
    ).rejects.toThrow(
      new RegExp(
        `Multiple active Supersonic projects[\\s\\S]*Supersonic \\(${PROJECT_A}\\)[\\s\\S]*Marketing \\(${PROJECT_B}\\)[\\s\\S]*--project[\\s\\S]*\\.supersonic\\/config\\.json`,
      ),
    )

    // Even with interactive=true, --json mode must refuse without prompting.
    const tty = makeTtyPair(['1'])
    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: true,
        jsonMode: true,
        input: tty.input,
        output: tty.output,
      }),
    ).rejects.toThrow(/Multiple active Supersonic projects/)
    expect(tty.readOutput()).toBe('')
  })

  it('refuses multiple active boards in non-TTY and --json modes with names, keys, and IDs', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [{ id: PROJECT_A, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [
            { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
            { id: BOARD_PRD, name: 'Product', key: 'PRD' },
          ],
        },
      },
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: false,
        jsonMode: false,
      }),
    ).rejects.toThrow(
      new RegExp(
        `Multiple active boards[\\s\\S]*Engineering \\[ENG\\] \\(${BOARD_ENG}\\)[\\s\\S]*Product \\[PRD\\] \\(${BOARD_PRD}\\)[\\s\\S]*--board[\\s\\S]*\\.supersonic\\/config\\.json`,
      ),
    )

    const tty = makeTtyPair(['1'])
    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: true,
        jsonMode: true,
        input: tty.input,
        output: tty.output,
      }),
    ).rejects.toThrow(/Multiple active boards/)
    expect(tty.readOutput()).toBe('')
  })

  it('prompts interactively in TTY mode for project and board and optionally saves .supersonic/config.json', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_B, name: 'Marketing' },
      ],
      boardsByProject: {
        [PROJECT_B]: {
          boards: [
            { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
            { id: BOARD_PRD, name: 'Product', key: 'PRD' },
          ],
        },
      },
    })

    const tty = makeTtyPair(['99', 'Marketing', 'invalid', 'PRD', 'maybe', 'y'])
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const resolved = await resolveProjectAndBoard({
      client,
      cwd,
      interactive: true,
      jsonMode: false,
      input: tty.input,
      output: tty.output,
    })

    expect(resolved).toMatchObject({
      projectId: PROJECT_B,
      boardId: BOARD_PRD,
      projectSource: 'picker',
      projectName: 'Marketing',
      boardName: 'Product',
      boardKey: 'PRD',
      linkedInSession: true,
    })

    const savedPath = join(cwd, PROJECT_CONFIG_FILENAME)
    expect(existsSync(savedPath)).toBe(true)
    expect(JSON.parse(readFileSync(savedPath, 'utf8'))).toEqual({
      project_id: PROJECT_B,
      board_id: BOARD_PRD,
    })

    const out = tty.readOutput()
    expect(out).toContain('Link workspace')
    expect(out).toContain('Invalid selection "99"')
    expect(out).toContain('Select board')
    expect(out).toContain('Unknown selection "invalid"')
    expect(out).toContain('Invalid answer "maybe"')
    expect(out).toContain(`Saved ${savedPath}`)
  })

  it('does not write .supersonic/config.json when interactive user declines saving', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_B, name: 'Marketing' },
      ],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
        },
      },
    })

    const tty = makeTtyPair(['1', 'n'])
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const resolved = await resolveProjectAndBoard({
      client,
      cwd,
      interactive: true,
      jsonMode: false,
      input: tty.input,
      output: tty.output,
    })

    expect(resolved).toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_ENG,
      projectSource: 'picker',
    })
    expect(existsSync(join(cwd, PROJECT_CONFIG_FILENAME))).toBe(false)
  })

  it('validates .supersonic/config.json and rejects stale, foreign, or archived project/board targets', async () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, PROJECT_CONFIG_FILENAME)
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_ARCHIVED, name: 'Archived Proj', archived: true },
      ],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [{ id: BOARD_ENG, name: 'Engineering', key: 'ENG' }],
          archived_boards: [{ id: BOARD_ARCHIVED, name: 'Old Board', key: 'OLD', archived: true }],
        },
      },
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    // 1. Valid .supersonic/config.json passes and preserves worktree_bootstrap
    saveProjectConfig(cwd, {
      project_id: PROJECT_A,
      board_id: BOARD_ENG,
      worktree_bootstrap: 'bun install',
    })
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).resolves.toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_ENG,
      projectSource: 'file',
      worktreeBootstrap: 'bun install',
    })

    // 2. Missing / foreign project_id in .supersonic/config.json
    writeFileSync(configPath, JSON.stringify({ project_id: PROJECT_MISSING, board_id: BOARD_ENG }))
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).rejects.toThrow(
      new RegExp(
        `Project "${PROJECT_MISSING}"[\\s\\S]*not found or is not accessible[\\s\\S]*Supersonic \\(${PROJECT_A}\\)`,
      ),
    )

    // 3. Archived project_id in .supersonic/config.json
    writeFileSync(configPath, JSON.stringify({ project_id: PROJECT_ARCHIVED }))
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).rejects.toThrow(new RegExp(`Project "${PROJECT_ARCHIVED}"[\\s\\S]*is archived`))

    // 4. Archived board_id in .supersonic/config.json
    writeFileSync(configPath, JSON.stringify({ project_id: PROJECT_A, board_id: BOARD_ARCHIVED }))
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).rejects.toThrow(
      new RegExp(
        `Board "${BOARD_ARCHIVED}"[\\s\\S]*is archived[\\s\\S]*Engineering \\[ENG\\] \\(${BOARD_ENG}\\)`,
      ),
    )

    // 5. Missing / foreign board_id via --board flag
    writeFileSync(configPath, JSON.stringify({ project_id: PROJECT_A, board_id: BOARD_ENG }))
    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        boardIdArg: BOARD_MISSING,
        interactive: false,
        jsonMode: false,
      }),
    ).rejects.toThrow(
      new RegExp(
        `Board "${BOARD_MISSING}" \\(from --board\\) was not found in project ${PROJECT_A}`,
      ),
    )
  })

  it('does not carry over .supersonic/config.json board_id when --project overrides to a different project', async () => {
    const cwd = makeTempDir()
    saveProjectConfig(cwd, { project_id: PROJECT_A, board_id: BOARD_ENG })

    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_B, name: 'Marketing' },
      ],
      boardsByProject: {
        [PROJECT_B]: {
          boards: [{ id: BOARD_PRD, name: 'Product', key: 'PRD' }],
        },
      },
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const resolved = await resolveProjectAndBoard({
      client,
      cwd,
      projectIdArg: PROJECT_B,
      interactive: false,
      jsonMode: false,
    })

    expect(resolved).toMatchObject({
      projectId: PROJECT_B,
      boardId: BOARD_PRD,
      projectSource: 'override',
    })
  })

  it('fails clearly when zero active projects or zero active boards exist', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [{ id: PROJECT_ARCHIVED, name: 'Archived Only', archived: true }],
      boardsByProject: {},
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).rejects.toThrow(/No active Supersonic projects found/)

    mockWorkspaceMcp({
      projects: [{ id: PROJECT_A, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [],
          archived_boards: [{ id: BOARD_ARCHIVED, name: 'Old', key: 'OLD', archived: true }],
        },
      },
    })
    await expect(
      resolveProjectAndBoard({ client, cwd, interactive: false, jsonMode: false }),
    ).rejects.toThrow(new RegExp(`No active boards found in project ${PROJECT_A}`))
  })

  it('handles cancellation via EOF or AbortSignal during interactive prompt', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [
        { id: PROJECT_A, name: 'Supersonic' },
        { id: PROJECT_B, name: 'Marketing' },
      ],
      boardsByProject: {},
    })

    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const eofTty = makeTtyPair([])
    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: true,
        jsonMode: false,
        input: eofTty.input,
        output: eofTty.output,
      }),
    ).rejects.toThrow(/Input closed before prompt completed/)

    const controller = new AbortController()
    const abortInput = Object.assign(new PassThrough(), { isTTY: true })
    const abortOutput = Object.assign(new PassThrough(), { isTTY: true })
    abortOutput.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (text.includes('Select [1-')) {
        controller.abort()
      }
    })
    await expect(
      resolveProjectAndBoard({
        client,
        cwd,
        interactive: true,
        jsonMode: false,
        input: abortInput,
        output: abortOutput,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/Cancelled/)
  })

  it('matches and resolves board selectors by UUID or case-insensitive key, deduplicating and surfacing archived/missing errors', async () => {
    const activeBoards = [
      { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
      { id: BOARD_PRD, name: 'Product', key: 'PRD' },
    ]
    const archivedBoards = [{ id: BOARD_ARCHIVED, name: 'Old', key: 'OLD', archived: true }]

    expect(matchBoardByIdOrKey(activeBoards, 'eng')?.id).toBe(BOARD_ENG)
    expect(matchBoardByIdOrKey(activeBoards, BOARD_PRD)?.key).toBe('PRD')
    expect(matchBoardByIdOrKey(activeBoards, 'missing')).toBeUndefined()

    const resolved = resolveBoardSelectors({
      selectors: ['eng', BOARD_PRD, 'ENG'],
      activeBoards,
      archivedBoards,
      projectId: PROJECT_A,
    })
    expect(resolved.map((b) => b.id)).toEqual([BOARD_ENG, BOARD_PRD])

    expect(() =>
      resolveBoardSelectors({
        selectors: ['old'],
        activeBoards,
        archivedBoards,
        projectId: PROJECT_A,
      }),
    ).toThrow(/is archived/)

    expect(() =>
      resolveBoardSelectors({
        selectors: ['NOPE'],
        activeBoards,
        archivedBoards,
        projectId: PROJECT_A,
      }),
    ).toThrow(/was not found/)

    // resolveProjectAndBoard also resolves --board by case-insensitive key
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [{ id: PROJECT_A, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_A]: { boards: activeBoards, archived_boards: archivedBoards },
      },
    })
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })
    const res = await resolveProjectAndBoard({
      client,
      cwd,
      boardIdArg: 'prd',
      interactive: false,
      jsonMode: false,
    })
    expect(res.boardId).toBe(BOARD_PRD)
    expect(res.boardKey).toBe('PRD')
  })

  it('still prompts for board selection in an unlinked repo with 1 project and >1 boards even when autoSelectBoardWhenLinked is set', async () => {
    const cwd = makeTempDir()
    mockWorkspaceMcp({
      projects: [{ id: PROJECT_A, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [
            { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
            { id: BOARD_PRD, name: 'Product', key: 'PRD' },
          ],
        },
      },
    })

    const tty = makeTtyPair(['PRD'])
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const resolved = await resolveProjectAndBoard({
      client,
      cwd,
      interactive: true,
      jsonMode: false,
      input: tty.input,
      output: tty.output,
      autoSaveConfig: true,
      autoSelectBoardWhenLinked: true,
    })

    expect(resolved).toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_PRD,
      boardKey: 'PRD',
      linkedInSession: true,
    })
    expect(tty.readOutput()).toContain('Select board')
    const savedPath = join(cwd, PROJECT_CONFIG_FILENAME)
    expect(JSON.parse(readFileSync(savedPath, 'utf8'))).toEqual({
      project_id: PROJECT_A,
      board_id: BOARD_PRD,
    })
  })

  it('auto-selects an enabled runner board (or first active board) without prompting when the workspace is already linked', async () => {
    const cwd = makeTempDir()
    saveProjectConfig(cwd, { project_id: PROJECT_A })

    mockWorkspaceMcp({
      projects: [{ id: PROJECT_A, name: 'Supersonic' }],
      boardsByProject: {
        [PROJECT_A]: {
          boards: [
            { id: BOARD_ENG, name: 'Engineering', key: 'ENG' },
            { id: BOARD_PRD, name: 'Product', key: 'PRD' },
          ],
        },
      },
    })

    const tty = makeTtyPair([])
    const client = new McpClient({ endpoint: DEFAULT_MCP_ENDPOINT, token: 'tok' })

    const resolvedEnabled = await resolveProjectAndBoard({
      client,
      cwd,
      interactive: true,
      jsonMode: false,
      input: tty.input,
      output: tty.output,
      autoSelectBoardWhenLinked: true,
      enabledRunnerBoardIds: [BOARD_PRD],
    })

    expect(resolvedEnabled).toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_PRD,
      boardKey: 'PRD',
    })
    expect(tty.readOutput()).toBe('')

    // Also applies when linked via explicit --project override
    const unlinkedDir = makeTempDir()
    const overrideTty = makeTtyPair([])
    const resolvedOverride = await resolveProjectAndBoard({
      client,
      cwd: unlinkedDir,
      projectIdArg: PROJECT_A,
      interactive: true,
      jsonMode: false,
      input: overrideTty.input,
      output: overrideTty.output,
      autoSelectBoardWhenLinked: true,
    })
    expect(resolvedOverride).toMatchObject({
      projectId: PROJECT_A,
      boardId: BOARD_ENG,
      boardKey: 'ENG',
    })
    expect(overrideTty.readOutput()).toBe('')
  })
})
