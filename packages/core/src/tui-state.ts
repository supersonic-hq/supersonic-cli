import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { normalizeServerUrl } from './config'
import type { BoardListItem } from './mcp-client'

export const TUI_STATE_FILENAME = 'tui-state.json'

export const TuiProjectStateSchema = z.object({
  last_board_id: z.string().min(1),
  updated_at: z.string().optional(),
})

export type TuiProjectState = z.infer<typeof TuiProjectStateSchema>

export const TuiStateSchema = z.object({
  version: z.literal(1).default(1),
  projects: z.record(z.string(), z.record(z.string(), TuiProjectStateSchema)).default({}),
})

export type TuiState = z.infer<typeof TuiStateSchema>

export function tuiStateFilePath(cacheDir: string): string {
  return join(cacheDir, TUI_STATE_FILENAME)
}

export function loadTuiState(cacheDir: string): TuiState {
  const filePath = tuiStateFilePath(cacheDir)
  if (!existsSync(filePath)) {
    return { version: 1, projects: {} }
  }
  try {
    const raw = readFileSync(filePath, 'utf8')
    const json: unknown = JSON.parse(raw)
    const parsed = TuiStateSchema.safeParse(json)
    if (parsed.success) {
      return parsed.data
    }
    return { version: 1, projects: {} }
  } catch {
    return { version: 1, projects: {} }
  }
}

export function getLastAccessedBoardId(
  cacheDir: string,
  serverUrl: string,
  projectId: string,
): string | undefined {
  const normalizedServer = normalizeServerUrl(serverUrl)
  const state = loadTuiState(cacheDir)
  return state.projects[normalizedServer]?.[projectId]?.last_board_id
}

export function saveLastAccessedBoardId(
  cacheDir: string,
  serverUrl: string,
  projectId: string,
  boardId: string,
  nowIso: string = new Date().toISOString(),
): string {
  const normalizedServer = normalizeServerUrl(serverUrl)
  const filePath = tuiStateFilePath(cacheDir)
  const current = loadTuiState(cacheDir)
  const serverProjects = current.projects[normalizedServer] ?? {}
  const nextState: TuiState = {
    version: 1,
    projects: {
      ...current.projects,
      [normalizedServer]: {
        ...serverProjects,
        [projectId]: {
          last_board_id: boardId,
          updated_at: nowIso,
        },
      },
    },
  }
  const validated = TuiStateSchema.parse(nextState)
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${String(process.pid)}.${String(Date.now())}.${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, filePath)
  return filePath
}

export interface ResolveInteractiveInitialBoardOptions {
  explicitBoardId?: string
  rememberedBoardId?: string
  configBoardId?: string
  enabledRunnerBoardIds?: readonly string[]
  activeBoards: readonly BoardListItem[]
}

/**
 * Resolves the initial `1 Board` view for interactive `supersonic tui` following exact precedence:
 * 1. Explicit CLI `--board` (first if multiple)
 * 2. Remembered `last_board_id` from cache (only if still active in the project)
 * 3. Workspace config `board_id` (`.supersonic/config.local.json` -> `.supersonic/config.json`)
 * 4. First enabled runner board that is active -> first active board in the project
 */
export function resolveInteractiveInitialBoard(
  options: ResolveInteractiveInitialBoardOptions,
): BoardListItem | undefined {
  const activeById = new Map<string, BoardListItem>()
  for (const board of options.activeBoards) {
    activeById.set(board.id, board)
  }

  if (options.explicitBoardId) {
    const explicit = activeById.get(options.explicitBoardId)
    if (explicit) {
      return explicit
    }
  }

  if (options.rememberedBoardId) {
    const remembered = activeById.get(options.rememberedBoardId)
    if (remembered) {
      return remembered
    }
  }

  if (options.configBoardId) {
    const configured = activeById.get(options.configBoardId)
    if (configured) {
      return configured
    }
  }

  for (const runnerBoardId of options.enabledRunnerBoardIds ?? []) {
    const activeRunnerBoard = activeById.get(runnerBoardId)
    if (activeRunnerBoard) {
      return activeRunnerBoard
    }
  }

  return options.activeBoards[0]
}
