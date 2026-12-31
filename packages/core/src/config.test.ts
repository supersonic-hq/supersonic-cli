import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_CONFIG_POST_HANDOFF_GRACE_MS,
  DEFAULT_MCP_ENDPOINT,
  DEFAULT_SERVER_URL,
  SUPERSONIC_VERSION,
  WorktreeUnavailableError,
  ensureSupersonicGitignore,
  findLocalConfigPath,
  findProjectConfigPath,
  findWorkspaceRoot,
  loadWorkspaceConfig,
  mcpEndpointForServer,
  mergeWorkspaceConfigs,
  normalizeServerUrl,
  parseSupersonicLocalConfig,
  parseSupersonicProjectConfig,
  resolveBoardRunnerRoles,
  resolveCacheDir,
  resolveConfigDir,
  resolveEnabledBoardRoles,
  resolveEnabledRunnerBoards,
  resolveProjectContext,
  resolveWebOpenerFromEnv,
  resolveWorktreeForBoardRole,
  saveLocalConfig,
  saveProjectConfig,
} from './config'
import corePackage from '../package.json' with { type: 'json' }

const PROJECT_ID = '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7'
const BOARD_ENG_ID = 'c4a60829-f2ef-41bc-a26e-80e4ba66c873'
const BOARD_OPS_ID = 'b7e34a10-2211-4455-8899-abcdef012345'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-config-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('strict workspace config schemas', () => {
  it('derives SUPERSONIC_VERSION from package.json as valid semver', () => {
    expect(SUPERSONIC_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(SUPERSONIC_VERSION).toBe(corePackage.version)
  })

  it('parses valid .supersonic/config.json payloads including optional $schema and team runner defaults', () => {
    const parsed = parseSupersonicProjectConfig(
      JSON.stringify({
        $schema: 'https://gosupersonic.sh/schemas/config.v1.json',
        project_id: PROJECT_ID,
        board_id: BOARD_ENG_ID,
        worktree_bootstrap: 'bun install --frozen-lockfile',
        default_agent: 'claude-code',
        custom_templates: {
          mybot: { command: 'mybot', args: ['--prompt', '{{prompt}}'] },
        },
        runner: {
          cooldown_ms: 15_000,
          permissions: 'prompt',
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Supersonic / ENG',
              roles: {
                developer: {},
                reviewer: { agent: 'codex', max_concurrency: 2, worktree: false },
              },
            },
          },
        },
      }),
    )

    expect(parsed.$schema).toBe('https://gosupersonic.sh/schemas/config.v1.json')
    expect(parsed.project_id).toBe(PROJECT_ID)
    expect(parsed.board_id).toBe(BOARD_ENG_ID)
    expect(parsed.worktree_bootstrap).toBe('bun install --frozen-lockfile')
    expect(parsed.default_agent).toBe('claude-code')
    expect(parsed.runner?.boards?.[BOARD_ENG_ID]?.roles?.['developer']).toEqual({})
  })

  it('rejects unknown keys and typos with .strict() on both config.json and config.local.json', () => {
    // Unknown top-level keys (e.g. theme, web_opener, auto_update, typos)
    expect(() =>
      parseSupersonicProjectConfig(JSON.stringify({ project_id: PROJECT_ID, theme: 'dark' })),
    ).toThrow()
    expect(() =>
      parseSupersonicProjectConfig(
        JSON.stringify({ project_id: PROJECT_ID, web_opener: 'open {url}' }),
      ),
    ).toThrow()
    expect(() =>
      parseSupersonicProjectConfig(JSON.stringify({ project_id: PROJECT_ID, auto_update: false })),
    ).toThrow()
    expect(() =>
      parseSupersonicLocalConfig(JSON.stringify({ default_agnt: 'claude-code' })),
    ).toThrow()
    expect(() => parseSupersonicLocalConfig(JSON.stringify({ theme: 'light' }))).toThrow()

    // Dropped redundant per-role permissions & legacy top-level runner.roles
    expect(() =>
      parseSupersonicLocalConfig(
        JSON.stringify({
          runner: {
            roles: { developer: { agent: 'claude-code' } },
          },
        }),
      ),
    ).toThrow()
    expect(() =>
      parseSupersonicLocalConfig(
        JSON.stringify({
          runner: {
            boards: {
              [BOARD_ENG_ID]: {
                roles: {
                  developer: { agent: 'claude-code', permissions: 'prompt' },
                },
              },
            },
          },
        }),
      ),
    ).toThrow()
  })

  it('rejects non-UUID project_id values', () => {
    expect(() =>
      parseSupersonicProjectConfig(JSON.stringify({ project_id: 'not-a-uuid' })),
    ).toThrow()
  })
})

describe('workspace config merge precedence & board_id runner resolution', () => {
  it('merges config.local.json on top of config.json with deterministic precedence and null opt-out', () => {
    const shared = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: PROJECT_ID,
        board_id: BOARD_ENG_ID,
        server_url: 'https://team.supersonic.test',
        default_agent: 'claude-code',
        custom_templates: {
          sharedBot: { command: 'shared-bot', args: ['--a'] },
          overrideBot: { command: 'old-bot', args: ['--old'] },
        },
        runner: {
          cooldown_ms: 20_000,
          permissions: 'auto',
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Supersonic / ENG',
              roles: {
                developer: { max_concurrency: 2 },
                reviewer: { agent: 'codex', max_concurrency: 1 },
              },
            },
            [BOARD_OPS_ID]: {
              name: 'Supersonic / OPS',
              roles: {
                operator: { agent: 'pi' },
              },
            },
          },
        },
      }),
    )

    const local = parseSupersonicLocalConfig(
      JSON.stringify({
        $schema: 'https://gosupersonic.sh/schemas/config.local.v1.json',
        default_agent: 'opencode',
        custom_templates: {
          overrideBot: { command: 'new-bot', args: ['--new'] },
          localBot: { command: 'local-bot', args: [] },
        },
        runner: {
          permissions: 'prompt',
          boards: {
            [BOARD_ENG_ID]: {
              roles: {
                developer: { max_concurrency: 4, worktree: false },
                reviewer: null,
              },
            },
          },
        },
      }),
    )

    const merged = mergeWorkspaceConfigs(shared, local)
    expect(merged.project_id).toBe(PROJECT_ID)
    expect(merged.server_url).toBe('https://team.supersonic.test')
    expect(merged.default_agent).toBe('opencode')
    expect(merged.runner.cooldown_ms).toBe(20_000)
    expect(merged.runner.post_handoff_grace_ms).toBe(DEFAULT_CONFIG_POST_HANDOFF_GRACE_MS)
    expect(merged.runner.permissions).toBe('prompt')
    expect(Object.keys(merged.custom_templates).toSorted()).toEqual([
      'localBot',
      'overrideBot',
      'sharedBot',
    ])
    expect(merged.custom_templates['overrideBot']?.command).toBe('new-bot')

    const engRoles = resolveBoardRunnerRoles(merged, BOARD_ENG_ID)
    expect(engRoles).toEqual({
      developer: {
        agent: 'opencode',
        max_concurrency: 4,
        worktree: false,
      },
    })
    expect(engRoles['reviewer']).toBeUndefined()

    const opsRoles = resolveBoardRunnerRoles(merged, BOARD_OPS_ID)
    expect(opsRoles).toEqual({
      operator: {
        agent: 'pi',
        max_concurrency: 1,
        worktree: true,
      },
    })
  })

  it('throws a clear error when a role omits agent and default_agent is unset', () => {
    const merged = mergeWorkspaceConfigs(
      parseSupersonicProjectConfig(
        JSON.stringify({
          project_id: PROJECT_ID,
          runner: {
            boards: {
              [BOARD_ENG_ID]: {
                roles: {
                  developer: {},
                },
              },
            },
          },
        }),
      ),
    )

    expect(() => resolveBoardRunnerRoles(merged, BOARD_ENG_ID)).toThrow(
      /no "agent" configured and no "default_agent" is set/i,
    )
  })

  it('preserves board & role settings when enabled: false, supports legacy null opt-outs, global runner.max_concurrency, and multi-board resolution independent of board_id', () => {
    const BOARD_CNT_ID = 'd9f12c34-5566-4777-8888-fedcba987654'

    const shared = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: PROJECT_ID,
        board_id: BOARD_ENG_ID, // Default board only — must NEVER restrict runner scope
        default_agent: 'claude-code',
        runner: {
          max_concurrency: 3,
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Engineering',
              roles: {
                developer: { agent: 'codex', max_concurrency: 2, worktree: true },
                reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
              },
            },
            [BOARD_CNT_ID]: {
              name: 'Content',
              enabled: true,
              roles: {
                writer: { agent: 'opencode', max_concurrency: 2, worktree: false },
                editor: { agent: 'pi', max_concurrency: 1 },
              },
            },
            [BOARD_OPS_ID]: {
              name: 'Ops',
              roles: {
                operator: { agent: 'codex', max_concurrency: 1 },
              },
            },
          },
        },
      }),
    )

    // Local config disables ENG's reviewer via enabled:false (preserving agent/max_concurrency/worktree),
    // disables OPS board via enabled:false (preserving operator settings),
    // deletes CNT's editor via legacy null, and overrides global max_concurrency to 2.
    const local = parseSupersonicLocalConfig(
      JSON.stringify({
        runner: {
          max_concurrency: 2,
          boards: {
            [BOARD_ENG_ID]: {
              roles: {
                reviewer: { enabled: false },
              },
            },
            [BOARD_CNT_ID]: {
              roles: {
                editor: null,
              },
            },
            [BOARD_OPS_ID]: {
              enabled: false,
            },
          },
        },
      }),
    )

    const merged = mergeWorkspaceConfigs(shared, local)
    expect(merged.runner.max_concurrency).toBe(2)

    // Disabled board and disabled role preserve all saved fields in merged config
    expect(merged.runner.boards[BOARD_OPS_ID]?.enabled).toBe(false)
    expect(merged.runner.boards[BOARD_OPS_ID]?.roles['operator']).toEqual({
      agent: 'codex',
      max_concurrency: 1,
    })
    expect(merged.runner.boards[BOARD_ENG_ID]?.roles['reviewer']).toEqual({
      agent: 'claude-code',
      max_concurrency: 1,
      worktree: false,
      enabled: false,
    })

    // Default resolveBoardRunnerRoles excludes disabled boards and disabled roles
    expect(resolveBoardRunnerRoles(merged, BOARD_OPS_ID)).toEqual({})
    expect(resolveBoardRunnerRoles(merged, BOARD_ENG_ID)).toEqual({
      developer: { agent: 'codex', max_concurrency: 2, worktree: true },
    })
    // includeDisabled: true still returns preserved settings for Runner Setup UI
    expect(resolveBoardRunnerRoles(merged, BOARD_OPS_ID, { includeDisabled: true })).toEqual({
      operator: { agent: 'codex', max_concurrency: 1, worktree: true },
    })
    expect(resolveBoardRunnerRoles(merged, BOARD_ENG_ID, { includeDisabled: true })).toEqual({
      developer: { agent: 'codex', max_concurrency: 2, worktree: true },
      reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
    })

    // Multi-board helper resolves ALL enabled boards/roles across the project regardless of workspace board_id
    const enabledBoards = resolveEnabledRunnerBoards(merged)
    expect(Object.keys(enabledBoards)).toEqual([BOARD_ENG_ID, BOARD_CNT_ID])
    expect(enabledBoards[BOARD_CNT_ID]?.roles).toEqual({
      writer: { agent: 'opencode', max_concurrency: 2, worktree: false },
    })

    const flatEnabled = resolveEnabledBoardRoles(merged)
    expect(flatEnabled.map((e) => `${e.boardId}:${e.role}`)).toEqual([
      `${BOARD_ENG_ID}:developer`,
      `${BOARD_CNT_ID}:writer`,
    ])

    // Explicit boardIds filter strictly scopes resolution
    expect(Object.keys(resolveEnabledRunnerBoards(merged, { boardIds: [BOARD_CNT_ID] }))).toEqual([
      BOARD_CNT_ID,
    ])
    expect(Object.keys(resolveEnabledRunnerBoards(merged, { boardIds: [BOARD_OPS_ID] }))).toEqual(
      [],
    )

    // Local max_concurrency: null resets shared cap back to unlimited (undefined)
    const unlimitedMerged = mergeWorkspaceConfigs(
      shared,
      parseSupersonicLocalConfig(JSON.stringify({ runner: { max_concurrency: null } })),
    )
    expect(unlimitedMerged.runner.max_concurrency).toBeUndefined()

    // Non-positive or non-integer runner.max_concurrency is rejected by schema
    expect(() =>
      parseSupersonicProjectConfig(
        JSON.stringify({ project_id: PROJECT_ID, runner: { max_concurrency: 0 } }),
      ),
    ).toThrow()
    expect(() =>
      parseSupersonicLocalConfig(JSON.stringify({ runner: { max_concurrency: -2 } })),
    ).toThrow()
    expect(() =>
      parseSupersonicLocalConfig(JSON.stringify({ runner: { max_concurrency: 1.5 } })),
    ).toThrow()

    // post_handoff_grace_ms parses in shared & local configs with local precedence
    const sharedGrace = parseSupersonicProjectConfig(
      JSON.stringify({ project_id: PROJECT_ID, runner: { post_handoff_grace_ms: 25_000 } }),
    )
    expect(mergeWorkspaceConfigs(sharedGrace).runner.post_handoff_grace_ms).toBe(25_000)
    const localGrace = parseSupersonicLocalConfig(
      JSON.stringify({ runner: { post_handoff_grace_ms: 12_000 } }),
    )
    expect(mergeWorkspaceConfigs(sharedGrace, localGrace).runner.post_handoff_grace_ms).toBe(12_000)
    expect(() =>
      parseSupersonicLocalConfig(JSON.stringify({ runner: { post_handoff_grace_ms: -1 } })),
    ).toThrow()
  })
})

describe('server URL, env dirs, gitignore, and directory walking', () => {
  it('normalizes server URLs and computes MCP endpoints', () => {
    expect(normalizeServerUrl()).toBe(DEFAULT_SERVER_URL)
    expect(normalizeServerUrl('https://example.test/')).toBe('https://example.test')
    expect(mcpEndpointForServer()).toBe(DEFAULT_MCP_ENDPOINT)
    expect(mcpEndpointForServer('https://example.test/')).toBe('https://example.test/mcp')
    expect(mcpEndpointForServer('https://example.test/mcp')).toBe('https://example.test/mcp')
  })

  it('resolves config dir, XDG cache dir, and SUPERSONIC_WEB_OPENER from env', () => {
    expect(resolveConfigDir({ SUPERSONIC_CONFIG_DIR: '/tmp/custom-supersonic' })).toBe(
      '/tmp/custom-supersonic',
    )
    expect(resolveConfigDir({ XDG_CONFIG_HOME: '/tmp/xdg' })).toBe('/tmp/xdg/supersonic')
    expect(resolveConfigDir({})).toMatch(/\.config\/supersonic$/)

    expect(resolveCacheDir({ SUPERSONIC_CACHE_DIR: '/tmp/custom-cache' })).toBe('/tmp/custom-cache')
    expect(resolveCacheDir({ XDG_CACHE_HOME: '/tmp/xdg-cache' })).toBe('/tmp/xdg-cache/supersonic')
    expect(resolveCacheDir({})).toMatch(/\.cache\/supersonic$/)

    expect(resolveWebOpenerFromEnv({ SUPERSONIC_WEB_OPENER: 'herdr-web {url}' })).toBe(
      'herdr-web {url}',
    )
    expect(resolveWebOpenerFromEnv({ SUPERSONIC_WEB_OPENER: '   ' })).toBeUndefined()
  })

  it('automatically creates and updates .supersonic/.gitignore without duplicating entries', () => {
    const root = makeTempDir()
    saveProjectConfig(root, { project_id: PROJECT_ID, board_id: BOARD_ENG_ID })

    const gitignorePath = join(root, '.supersonic', '.gitignore')
    expect(existsSync(gitignorePath)).toBe(true)
    expect(readFileSync(gitignorePath, 'utf8')).toBe('config.local.json\nruns/\nworktrees/\n')

    // Preserve custom user lines and avoid duplicates
    writeFileSync(gitignorePath, 'custom.tmp\nruns/\n', 'utf8')
    ensureSupersonicGitignore(root)
    expect(readFileSync(gitignorePath, 'utf8')).toBe(
      'custom.tmp\nruns/\nconfig.local.json\nworktrees/\n',
    )

    // Saving config.local.json also ensures .gitignore
    const root2 = makeTempDir()
    saveLocalConfig(root2, { default_agent: 'codex' })
    expect(readFileSync(join(root2, '.supersonic', '.gitignore'), 'utf8')).toBe(
      'config.local.json\nruns/\nworktrees/\n',
    )
  })

  it('walks parent directories including inside .supersonic/worktrees/<task> and merges parent config.local.json', async () => {
    const root = makeTempDir()
    saveProjectConfig(root, {
      project_id: PROJECT_ID,
      board_id: BOARD_ENG_ID,
      default_agent: 'claude-code',
    })
    saveLocalConfig(root, {
      default_agent: 'codex',
    })

    // Nested directory inside repo
    const nested = join(root, 'packages', 'app')
    mkdirSync(nested, { recursive: true })
    expect(findProjectConfigPath(nested)).toBe(join(root, '.supersonic', 'config.json'))
    expect(findLocalConfigPath(nested)).toBe(join(root, '.supersonic', 'config.local.json'))
    expect(findWorkspaceRoot(nested)).toBe(root)

    // Worktree without checked-out config.json
    const worktreeWithoutConfig = join(root, '.supersonic', 'worktrees', 'ENG-101', 'src')
    mkdirSync(worktreeWithoutConfig, { recursive: true })
    expect(findProjectConfigPath(worktreeWithoutConfig)).toBe(
      join(root, '.supersonic', 'config.json'),
    )
    const loadedFromWorktree = loadWorkspaceConfig(worktreeWithoutConfig)
    expect(loadedFromWorktree.config.project_id).toBe(PROJECT_ID)
    expect(loadedFromWorktree.config.default_agent).toBe('codex')

    // Worktree WITH its own checked-out committed .supersonic/config.json still picks up parent config.local.json
    const worktreeWithConfig = join(root, '.supersonic', 'worktrees', 'ENG-102')
    saveProjectConfig(worktreeWithConfig, {
      project_id: PROJECT_ID,
      board_id: BOARD_ENG_ID,
      default_agent: 'claude-code',
    })
    const loadedFromCheckedOutWorktree = loadWorkspaceConfig(join(worktreeWithConfig, 'sub'))
    expect(loadedFromCheckedOutWorktree.configPath).toBe(
      join(worktreeWithConfig, '.supersonic', 'config.json'),
    )
    expect(loadedFromCheckedOutWorktree.localConfigPath).toBe(
      join(root, '.supersonic', 'config.local.json'),
    )
    expect(loadedFromCheckedOutWorktree.config.default_agent).toBe('codex')

    const resolved = await resolveProjectContext({ cwd: nested })
    expect(resolved.source).toBe('file')
    expect(resolved.config.project_id).toBe(PROJECT_ID)
    expect(resolved.config.default_agent).toBe('codex')
  })

  it('supports explicit overrides and interactive picker fallback', async () => {
    const emptyDir = makeTempDir()

    const override = await resolveProjectContext({
      cwd: emptyDir,
      projectId: PROJECT_ID,
      boardId: BOARD_ENG_ID,
    })
    expect(override.source).toBe('override')
    expect(override.config.board_id).toBe(BOARD_ENG_ID)

    const picked = await resolveProjectContext({
      cwd: emptyDir,
      pickProjectBoard: async () => ({
        project_id: PROJECT_ID,
      }),
    })
    expect(picked.source).toBe('picker')
    expect(picked.config.project_id).toBe(PROJECT_ID)

    await expect(resolveProjectContext({ cwd: emptyDir })).rejects.toThrow(
      /No \.supersonic\/config\.json/,
    )
  })

  it('validates, trims, merges, and resolves per-role model config across config.json and config.local.json', () => {
    // Trims valid non-empty models and rejects empty/whitespace-only model strings
    const parsedShared = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: PROJECT_ID,
        default_agent: 'claude-code',
        runner: {
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Content / CNT',
              roles: {
                writer: { agent: 'claude-code', model: '  opus  ' },
                editor: { agent: 'antigravity', model: 'gemini-neon' },
                researcher: { agent: 'pi' },
              },
            },
          },
        },
      }),
    )
    expect(parsedShared.runner?.boards?.[BOARD_ENG_ID]?.roles?.['writer']?.model).toBe('opus')

    expect(() =>
      parseSupersonicProjectConfig(
        JSON.stringify({
          project_id: PROJECT_ID,
          runner: {
            boards: {
              [BOARD_ENG_ID]: {
                roles: { writer: { agent: 'claude-code', model: '' } },
              },
            },
          },
        }),
      ),
    ).toThrow()

    expect(() =>
      parseSupersonicLocalConfig(
        JSON.stringify({
          runner: {
            boards: {
              [BOARD_ENG_ID]: {
                roles: { writer: { model: '   ' } },
              },
            },
          },
        }),
      ),
    ).toThrow()

    // Local config overrides one role's model, sets a model on a shared role without one,
    // and overrides max_concurrency without clobbering shared model
    const parsedLocal = parseSupersonicLocalConfig(
      JSON.stringify({
        runner: {
          boards: {
            [BOARD_ENG_ID]: {
              roles: {
                writer: { max_concurrency: 2 },
                editor: { model: 'gemini-pro' },
                researcher: { model: 'grok-4' },
              },
            },
          },
        },
      }),
    )

    const merged = mergeWorkspaceConfigs(parsedShared, parsedLocal)
    const roles = resolveBoardRunnerRoles(merged, BOARD_ENG_ID)
    expect(roles).toEqual({
      writer: {
        agent: 'claude-code',
        model: 'opus',
        max_concurrency: 2,
        worktree: true,
      },
      editor: {
        agent: 'antigravity',
        model: 'gemini-pro',
        max_concurrency: 1,
        worktree: true,
      },
      researcher: {
        agent: 'pi',
        model: 'grok-4',
        max_concurrency: 1,
        worktree: true,
      },
    })

    // Omitting model leaves the key undefined/absent
    const sharedOnly = mergeWorkspaceConfigs(parsedShared, undefined)
    const sharedRoles = resolveBoardRunnerRoles(sharedOnly, BOARD_ENG_ID)
    expect(sharedRoles['researcher']).toEqual({
      agent: 'pi',
      max_concurrency: 1,
      worktree: true,
    })
    expect('model' in (sharedRoles['researcher'] ?? {})).toBe(false)
  })

  it('supports board-level worktree defaults, role overrides, and non-git auto-detection with fail-fast on explicit worktree: true', () => {
    const shared = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: PROJECT_ID,
        default_agent: 'claude-code',
        runner: {
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Engineering / ENG',
              roles: {
                developer: {},
                reviewer: { worktree: false },
              },
            },
            [BOARD_OPS_ID]: {
              name: 'Content / CNT',
              worktree: false,
              roles: {
                writer: {},
                demo: { worktree: true },
              },
            },
          },
        },
      }),
    )

    const local = parseSupersonicLocalConfig(
      JSON.stringify({
        runner: {
          boards: {
            [BOARD_OPS_ID]: {
              roles: {
                editor: { agent: 'antigravity' },
              },
            },
          },
        },
      }),
    )

    const merged = mergeWorkspaceConfigs(shared, local)
    // Shared board.worktree is preserved when local omits it
    expect(merged.runner.boards[BOARD_OPS_ID]?.worktree).toBe(false)
    expect(merged.runner.boards[BOARD_ENG_ID]?.worktree).toBeUndefined()

    // Git repo precedence: role.worktree ?? board.worktree ?? true
    expect(resolveBoardRunnerRoles(merged, BOARD_ENG_ID, { isGitRepo: true })).toEqual({
      developer: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
    })
    expect(resolveBoardRunnerRoles(merged, BOARD_OPS_ID, { isGitRepo: true })).toEqual({
      writer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
      demo: { agent: 'claude-code', max_concurrency: 1, worktree: true },
      editor: { agent: 'antigravity', max_concurrency: 1, worktree: false },
    })

    // Local board.worktree overrides shared board.worktree
    const mergedWithLocalBoardWt = mergeWorkspaceConfigs(
      shared,
      parseSupersonicLocalConfig(
        JSON.stringify({
          runner: {
            boards: {
              [BOARD_ENG_ID]: {
                worktree: false,
              },
            },
          },
        }),
      ),
    )
    expect(mergedWithLocalBoardWt.runner.boards[BOARD_ENG_ID]?.worktree).toBe(false)
    expect(
      resolveWorktreeForBoardRole(mergedWithLocalBoardWt, BOARD_ENG_ID, 'developer', {
        isGitRepo: true,
      }),
    ).toBe(false)
    // Unconfigured role / null role inherits board.worktree
    expect(
      resolveWorktreeForBoardRole(mergedWithLocalBoardWt, BOARD_ENG_ID, null, {
        isGitRepo: true,
      }),
    ).toBe(false)

    // Non-git workspace: unset worktree defaults to false (inPlace: true)
    expect(resolveBoardRunnerRoles(merged, BOARD_ENG_ID, { isGitRepo: false })).toEqual({
      developer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
      reviewer: { agent: 'claude-code', max_concurrency: 1, worktree: false },
    })
    expect(
      resolveWorktreeForBoardRole(merged, BOARD_ENG_ID, 'unlisted-role', {
        isGitRepo: false,
      }),
    ).toBe(false)

    // Non-git workspace: explicit role.worktree: true fails fast with actionable error
    expect(() =>
      resolveBoardRunnerRoles(merged, BOARD_OPS_ID, {
        isGitRepo: false,
        workspaceRoot: '/tmp/content-workspace',
      }),
    ).toThrow(WorktreeUnavailableError)
    expect(() =>
      resolveEnabledRunnerBoards(merged, {
        isGitRepo: false,
        workspaceRoot: '/tmp/content-workspace',
      }),
    ).toThrow(/not a Git repository.*runner role "demo".*"worktree": true.*set "worktree": false/i)

    // Non-git workspace: explicit board.worktree: true fails fast when role does not override to false
    const explicitBoardWt = mergeWorkspaceConfigs(
      parseSupersonicProjectConfig(
        JSON.stringify({
          project_id: PROJECT_ID,
          default_agent: 'pi',
          runner: {
            boards: {
              [BOARD_OPS_ID]: {
                name: 'Content / CNT',
                worktree: true,
                roles: {
                  writer: {},
                },
              },
            },
          },
        }),
      ),
    )
    expect(() =>
      resolveEnabledBoardRoles(explicitBoardWt, {
        isGitRepo: false,
        workspaceRoot: '/tmp/content-workspace',
      }),
    ).toThrow(/not a Git repository.*board Content \/ CNT.*explicitly sets "worktree": true/i)
  })

  it('parses per-role thinking with strict validation and supports local overrides and null-clearing', () => {
    const shared = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: PROJECT_ID,
        default_agent: 'claude-code',
        runner: {
          boards: {
            [BOARD_ENG_ID]: {
              name: 'Engineering',
              roles: {
                developer: { model: 'opus', thinking: 'high', max_concurrency: 2 },
                reviewer: { agent: 'codex', model: 'gpt-5.4', thinking: 'xhigh' },
              },
            },
          },
        },
      }),
    )

    // Strict schema rejects empty/whitespace thinking and unknown typos
    expect(() =>
      parseSupersonicProjectConfig(
        JSON.stringify({
          project_id: PROJECT_ID,
          runner: {
            boards: {
              [BOARD_ENG_ID]: { roles: { developer: { thinking: '   ' } } },
            },
          },
        }),
      ),
    ).toThrow()
    expect(() =>
      parseSupersonicLocalConfig(
        JSON.stringify({
          runner: {
            boards: {
              [BOARD_ENG_ID]: { roles: { developer: { thinkng: 'high' } } },
            },
          },
        }),
      ),
    ).toThrow()

    // Local config overrides one role's thinking and clears shared model & thinking with null
    const local = parseSupersonicLocalConfig(
      JSON.stringify({
        runner: {
          boards: {
            [BOARD_ENG_ID]: {
              roles: {
                developer: { model: null, thinking: 'medium' },
                reviewer: { thinking: null },
              },
            },
          },
        },
      }),
    )

    const merged = mergeWorkspaceConfigs(shared, local)
    const resolved = resolveBoardRunnerRoles(merged, BOARD_ENG_ID)
    expect(resolved['developer']).toEqual({
      agent: 'claude-code',
      thinking: 'medium',
      max_concurrency: 2,
      worktree: true,
    })
    expect(resolved['developer']?.model).toBeUndefined()
    expect(resolved['reviewer']).toEqual({
      agent: 'codex',
      model: 'gpt-5.4',
      max_concurrency: 1,
      worktree: true,
    })
    expect(resolved['reviewer']?.thinking).toBeUndefined()
  })
})
