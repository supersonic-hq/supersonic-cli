import type { TuiMouseEvent } from '@earendil-works/pi-tui'
import type { AgentPermissionMode } from './config'
import {
  applyRoleModel,
  applyRoleThinking,
  handleModelPickerKey,
  handleThinkingPickerKey,
  openModelPickerForRole,
  openThinkingPickerForRole,
  updateRoleWithAgentChange,
} from './tui-runner-setup-pickers'
import {
  NO_ENABLED_BOARDS_NOTICE,
  RUNNER_SETUP_BOARD_ENABLED_ROW,
  RUNNER_SETUP_BOARD_TABS_ROW,
  RUNNER_SETUP_DESKTOP_MIN_WIDTH,
  RUNNER_SETUP_MAX_CONCURRENCY,
  RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY,
  RUNNER_SETUP_MIN_CONCURRENCY,
  buildModelPickerItems,
  getGlobalConcurrencyRow,
  getMinRow,
  getModelOptionsForAgent,
  getPermissionsRow,
  getThinkingChoicesForRole,
  syncActiveBoardFields,
  updateActiveBoardDraft,
  type RunnerSetupAction,
  type RunnerSetupColumn,
  type RunnerSetupHitMap,
  type RunnerSetupMissingBinaryEntry,
  type RunnerSetupRect,
  type RunnerSetupState,
} from './tui-runner-setup-state'

interface FocusStop {
  row: number
  col: RunnerSetupColumn
}

function buildFocusStops(setup: RunnerSetupState): FocusStop[] {
  const stops: FocusStop[] = []
  if (setup.boards.length > 1) {
    stops.push({ row: RUNNER_SETUP_BOARD_TABS_ROW, col: 'enabled' })
  }
  stops.push({ row: RUNNER_SETUP_BOARD_ENABLED_ROW, col: 'enabled' })
  for (let i = 0; i < setup.roles.length; i++) {
    const role = setup.roles[i]!
    stops.push({ row: i, col: 'enabled' })
    stops.push({ row: i, col: 'agent' })
    if (role.agent !== null) {
      stops.push({ row: i, col: 'model' })
      stops.push({ row: i, col: 'thinking' })
      stops.push({ row: i, col: 'concurrency' })
      if (setup.isGitRepo) {
        stops.push({ row: i, col: 'worktree' })
      }
    }
  }
  stops.push({ row: getPermissionsRow(setup), col: 'enabled' })
  stops.push({ row: getGlobalConcurrencyRow(setup), col: 'enabled' })
  return stops
}

function stepFocusStop(setup: RunnerSetupState, delta: 1 | -1, wrap: boolean): RunnerSetupState {
  const stops = buildFocusStops(setup)
  if (stops.length === 0) {
    return setup
  }
  let idx = stops.findIndex((s) => s.row === setup.focusedRow && s.col === setup.focusedCol)
  if (idx === -1) {
    idx = stops.findIndex((s) => s.row === setup.focusedRow)
  }
  if (idx === -1) {
    idx = 0
  }
  const nextIdx = wrap
    ? (idx + delta + stops.length) % stops.length
    : Math.max(0, Math.min(stops.length - 1, idx + delta))
  const target = stops[nextIdx]!
  return {
    ...setup,
    focusedRow: target.row,
    focusedCol: target.col,
  }
}

function stepFocusRow(setup: RunnerSetupState, delta: 1 | -1): RunnerSetupState {
  const minRow = getMinRow(setup)
  const maxRow = getGlobalConcurrencyRow(setup)
  const nextRow = Math.max(minRow, Math.min(maxRow, setup.focusedRow + delta))
  if (nextRow < 0 || nextRow >= setup.roles.length) {
    return { ...setup, focusedRow: nextRow, focusedCol: 'enabled' }
  }
  const targetRole = setup.roles[nextRow]
  const nextCol: RunnerSetupColumn =
    targetRole && targetRole.agent === null && setup.focusedCol !== 'enabled'
      ? 'agent'
      : !setup.isGitRepo && setup.focusedCol === 'worktree'
        ? 'concurrency'
        : setup.focusedCol
  return {
    ...setup,
    focusedRow: nextRow,
    focusedCol: nextCol,
  }
}

function switchBoardTab(setup: RunnerSetupState, nextIndex: number): RunnerSetupState {
  if (setup.boards.length <= 1) {
    return setup
  }
  const bounded = ((nextIndex % setup.boards.length) + setup.boards.length) % setup.boards.length
  if (bounded === setup.activeBoardIndex) {
    return setup
  }
  const targetBoard = setup.boards[bounded]!
  const nextRow =
    setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW
      ? RUNNER_SETUP_BOARD_TABS_ROW
      : setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
        ? RUNNER_SETUP_BOARD_ENABLED_ROW
        : setup.focusedRow >= setup.roles.length
          ? Math.min(
              targetBoard.roles.length + 1,
              setup.focusedRow - setup.roles.length + targetBoard.roles.length,
            )
          : Math.min(Math.max(0, targetBoard.roles.length - 1), setup.focusedRow)

  const targetRole =
    nextRow >= 0 && nextRow < targetBoard.roles.length ? targetBoard.roles[nextRow] : undefined
  const nextCol: RunnerSetupColumn =
    nextRow < 0 || nextRow >= targetBoard.roles.length
      ? 'enabled'
      : targetRole && targetRole.agent === null && setup.focusedCol !== 'enabled'
        ? 'agent'
        : !setup.isGitRepo && setup.focusedCol === 'worktree'
          ? 'concurrency'
          : setup.focusedCol

  return syncActiveBoardFields({
    ...setup,
    activeBoardIndex: bounded,
    focusedRow: nextRow,
    focusedCol: nextCol,
    agentPicker: null,
    modelPicker: null,
    thinkingPicker: null,
  })
}

function findMissingBinaries(setup: RunnerSetupState): RunnerSetupMissingBinaryEntry[] {
  const missing: RunnerSetupMissingBinaryEntry[] = []
  for (const board of setup.boards) {
    if (!board.enabled) {
      continue
    }
    for (const draft of board.roles) {
      if (!draft.enabled || draft.agent === null) {
        continue
      }
      const meta = setup.agents.find((a) => a.id === draft.agent)
      if (meta && !meta.installed) {
        missing.push({
          boardId: board.boardId,
          boardKey: board.boardKey || board.boardName,
          role: draft.role,
          agent: meta.id,
          binary: meta.binary,
        })
      }
    }
  }
  return missing
}

function countEnabledBoardRoles(setup: RunnerSetupState): number {
  let count = 0
  for (const board of setup.boards) {
    if (!board.enabled) {
      continue
    }
    for (const role of board.roles) {
      if (role.enabled && role.agent !== null) {
        count += 1
      }
    }
  }
  return count
}

function hasAnyExistingConfig(setup: RunnerSetupState): boolean {
  return setup.boards.some((b) => b.wasConfigured)
}

function attemptSave(
  setup: RunnerSetupState,
  mode: 'save_and_start' | 'save_only',
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const enabledCount = countEnabledBoardRoles(setup)
  if (enabledCount === 0 && (mode === 'save_and_start' || !hasAnyExistingConfig(setup))) {
    return {
      state: {
        ...setup,
        validationNotice: NO_ENABLED_BOARDS_NOTICE,
        confirmMissingBinaries: null,
      },
      action: { type: 'none' },
    }
  }

  const missingAgents = findMissingBinaries(setup)
  if (missingAgents.length > 0) {
    return {
      state: {
        ...setup,
        validationNotice: null,
        confirmMissingBinaries: {
          mode,
          missingAgents,
        },
      },
      action: { type: 'none' },
    }
  }

  return {
    state: {
      ...setup,
      validationNotice: null,
      confirmMissingBinaries: null,
    },
    action: { type: 'save', startRunner: mode === 'save_and_start' },
  }
}

function adjustGlobalConcurrency(current: number | null, delta: 1 | -1): number | null {
  if (delta > 0) {
    if (current === null) {
      return 1
    }
    return Math.min(RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY, current + 1)
  }
  if (current === null) {
    return null
  }
  if (current <= 1) {
    return null
  }
  return current - 1
}

function cycleGlobalConcurrency(current: number | null): number | null {
  if (current === null) {
    return 1
  }
  if (current >= RUNNER_SETUP_MAX_GLOBAL_CONCURRENCY) {
    return null
  }
  return current + 1
}

function toggleRoleEnabled(setup: RunnerSetupState, roleIdx: number): RunnerSetupState {
  const target = setup.roles[roleIdx]
  if (!target) {
    return setup
  }
  const nextEnabled = !target.enabled
  if (nextEnabled && target.agent === null) {
    const fallbackAgent =
      setup.agentChoices.find((choice): choice is string => choice !== null) ?? null
    const changed = updateRoleWithAgentChange(target, fallbackAgent)
    return updateActiveBoardDraft(
      {
        ...setup,
        validationNotice: changed.notice,
      },
      (board) => ({
        ...board,
        roles: board.roles.map((r, i) =>
          i === roleIdx ? { ...changed.nextRole, enabled: fallbackAgent !== null } : r,
        ),
      }),
    )
  }
  return updateActiveBoardDraft(
    {
      ...setup,
      validationNotice: null,
    },
    (board) => ({
      ...board,
      roles: board.roles.map((r, i) => (i === roleIdx ? { ...r, enabled: nextEnabled } : r)),
    }),
  )
}

function toggleBoardEnabled(setup: RunnerSetupState): RunnerSetupState {
  return updateActiveBoardDraft(
    {
      ...setup,
      validationNotice: null,
    },
    (board) => ({
      ...board,
      enabled: !board.enabled,
    }),
  )
}

export interface HandleRunnerSetupKeyOptions {
  width?: number
}

export function handleRunnerSetupKey(
  setup: RunnerSetupState,
  key: string,
  options: HandleRunnerSetupKeyOptions = {},
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const width = options.width ?? 90
  const isDesktop = width >= RUNNER_SETUP_DESKTOP_MIN_WIDTH

  // 1. Missing-binary inline confirmation takes priority
  if (setup.confirmMissingBinaries) {
    const confirm = setup.confirmMissingBinaries
    if (key === 'y' || key === 'Y' || key === '\r' || key === '\n') {
      return {
        state: { ...setup, confirmMissingBinaries: null, validationNotice: null },
        action: { type: 'save', startRunner: confirm.mode === 'save_and_start' },
      }
    }
    if (key === 'n' || key === 'N' || key === '\u001b') {
      return {
        state: { ...setup, confirmMissingBinaries: null },
        action: { type: 'none' },
      }
    }
    return { state: setup, action: { type: 'none' } }
  }

  // 2. Inline scrollable agent picker overlay
  if (setup.agentPicker) {
    const picker = setup.agentPicker
    const choiceCount = setup.agentChoices.length
    if (key === '\u001b') {
      return {
        state: { ...setup, agentPicker: null },
        action: { type: 'none' },
      }
    }
    if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
      const nextIdx = choiceCount > 0 ? Math.min(choiceCount - 1, picker.selectedIndex + 1) : 0
      return {
        state: {
          ...setup,
          agentPicker: { ...picker, selectedIndex: nextIdx },
        },
        action: { type: 'none' },
      }
    }
    if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
      const nextIdx = Math.max(0, picker.selectedIndex - 1)
      return {
        state: {
          ...setup,
          agentPicker: { ...picker, selectedIndex: nextIdx },
        },
        action: { type: 'none' },
      }
    }
    if (key === '\r' || key === '\n' || key === ' ') {
      const chosen = setup.agentChoices[picker.selectedIndex] ?? null
      const currentRoleDraft = setup.roles[picker.roleIndex]
      const changed = currentRoleDraft ? updateRoleWithAgentChange(currentRoleDraft, chosen) : null
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          agentPicker: null,
          validationNotice: changed?.notice ?? null,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === picker.roleIndex && changed ? changed.nextRole : r,
          ),
        }),
      )
      return { state: nextState, action: { type: 'none' } }
    }
    return { state: setup, action: { type: 'none' } }
  }

  // 2b. Inline model picker overlay (supports filter + direct custom model ID entry)
  if (setup.modelPicker) {
    return handleModelPickerKey(setup, key)
  }

  // 2c. Inline thinking / effort picker overlay
  if (setup.thinkingPicker) {
    return handleThinkingPickerKey(setup, key)
  }

  // 3. Cancel without writing
  if (key === '\u001b') {
    return { state: setup, action: { type: 'cancel' } }
  }

  // 4. Direct board tab shortcuts `[` / `]` (and `<` / `>`) when >1 board exists
  if (setup.boards.length > 1) {
    if (key === '[' || key === '<') {
      return { state: switchBoardTab(setup, setup.activeBoardIndex - 1), action: { type: 'none' } }
    }
    if (key === ']' || key === '>') {
      return { state: switchBoardTab(setup, setup.activeBoardIndex + 1), action: { type: 'none' } }
    }
  }

  // 5. Save & Start (Enter) / Save only (s)
  if (key === '\r' || key === '\n') {
    return attemptSave(setup, 'save_and_start')
  }
  if (key === 's' || key === 'S') {
    return attemptSave(setup, 'save_only')
  }

  // 6. Row / Field navigation
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const next = isDesktop ? stepFocusRow(setup, 1) : stepFocusStop(setup, 1, false)
    return { state: next, action: { type: 'none' } }
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const next = isDesktop ? stepFocusRow(setup, -1) : stepFocusStop(setup, -1, false)
    return { state: next, action: { type: 'none' } }
  }
  if (key === '\t') {
    return { state: stepFocusStop(setup, 1, true), action: { type: 'none' } }
  }
  if (key === '\u001b[Z') {
    return { state: stepFocusStop(setup, -1, true), action: { type: 'none' } }
  }

  const onBoardTabsRow = setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW && setup.boards.length > 1
  const onBoardEnabledRow = setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
  const onPermissionsRow = setup.focusedRow === getPermissionsRow(setup)
  const onGlobalConcurrencyRow = setup.focusedRow >= getGlobalConcurrencyRow(setup)
  const currentRole =
    setup.focusedRow >= 0 && setup.focusedRow < setup.roles.length
      ? setup.roles[setup.focusedRow]
      : undefined

  // 7. Direct concurrency +/- shortcuts on role rows or Global max concurrency row
  if (key === '+' || key === '=' || key === '-') {
    const delta: 1 | -1 = key === '-' ? -1 : 1
    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, delta),
        },
        action: { type: 'none' },
      }
    }
    if (currentRole && currentRole.agent !== null) {
      const nextConc = Math.max(
        RUNNER_SETUP_MIN_CONCURRENCY,
        Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
      )
      return {
        state: updateActiveBoardDraft({ ...setup, validationNotice: null }, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  // 7b. Quick-clear Backspace/Delete on model or thinking column
  if (
    (key === '\u007f' || key === '\b' || key === '\u001b[3~') &&
    currentRole &&
    currentRole.agent !== null
  ) {
    if (setup.focusedCol === 'model') {
      return { state: applyRoleModel(setup, setup.focusedRow, null), action: { type: 'none' } }
    }
    if (setup.focusedCol === 'thinking') {
      return { state: applyRoleThinking(setup, setup.focusedRow, null), action: { type: 'none' } }
    }
  }

  // 8. Value editing: Left/Right (and h/l)
  const isLeft = key === '\u001b[D' || key === '\u001bOD' || key === 'h'
  const isRight = key === '\u001b[C' || key === '\u001bOC' || key === 'l'

  if (isLeft || isRight) {
    const delta: 1 | -1 = isRight ? 1 : -1

    if (onBoardTabsRow) {
      return {
        state: switchBoardTab(setup, setup.activeBoardIndex + delta),
        action: { type: 'none' },
      }
    }

    if (onBoardEnabledRow) {
      return { state: toggleBoardEnabled(setup), action: { type: 'none' } }
    }

    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, delta),
        },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'enabled') {
      return { state: toggleRoleEnabled(setup, setup.focusedRow), action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const choices = setup.agentChoices
      if (choices.length === 0) {
        return { state: setup, action: { type: 'none' } }
      }
      const curIdx = choices.indexOf(currentRole.agent)
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + choices.length) % choices.length
      const nextAgent = choices[nextIdx] ?? null
      const changed = updateRoleWithAgentChange(currentRole, nextAgent)
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          focusedCol: nextAgent === null ? 'agent' : setup.focusedCol,
          validationNotice: changed.notice,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) => (i === setup.focusedRow ? changed.nextRole : r)),
        }),
      )
      return { state: nextState, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'model' && currentRole.agent !== null) {
      const modelOptions = getModelOptionsForAgent(setup, currentRole.agent, currentRole.model)
      const choices: Array<string | null> = [null, ...modelOptions.map((opt) => opt.id)]
      const curVal = currentRole.model?.trim() || null
      const curIdx = choices.indexOf(curVal)
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + choices.length) % choices.length
      return {
        state: applyRoleModel(setup, setup.focusedRow, choices[nextIdx] ?? null),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'thinking' && currentRole.agent !== null) {
      const choices = getThinkingChoicesForRole(currentRole.agent)
      const curVal = currentRole.thinking?.trim() || null
      const curIdx = choices.indexOf(curVal)
      const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + choices.length) % choices.length
      return {
        state: applyRoleThinking(setup, setup.focusedRow, choices[nextIdx] ?? null),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const nextConc = Math.max(
        RUNNER_SETUP_MIN_CONCURRENCY,
        Math.min(RUNNER_SETUP_MAX_CONCURRENCY, currentRole.maxConcurrency + delta),
      )
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null && setup.isGitRepo) {
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  // 9. Space: toggle board/role enabled, worktree, permissions, global cap, or open agent picker
  if (key === ' ') {
    if (onBoardTabsRow) {
      return {
        state: switchBoardTab(setup, setup.activeBoardIndex + 1),
        action: { type: 'none' },
      }
    }

    if (onBoardEnabledRow) {
      return { state: toggleBoardEnabled(setup), action: { type: 'none' } }
    }

    if (onPermissionsRow) {
      const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
      return {
        state: { ...setup, permissions: nextPerm },
        action: { type: 'none' },
      }
    }

    if (onGlobalConcurrencyRow) {
      return {
        state: {
          ...setup,
          globalMaxConcurrency: cycleGlobalConcurrency(setup.globalMaxConcurrency),
        },
        action: { type: 'none' },
      }
    }

    if (!currentRole) {
      return { state: setup, action: { type: 'none' } }
    }

    if (setup.focusedCol === 'enabled') {
      return { state: toggleRoleEnabled(setup, setup.focusedRow), action: { type: 'none' } }
    }

    if (setup.focusedCol === 'agent') {
      const curIdx = Math.max(0, setup.agentChoices.indexOf(currentRole.agent))
      return {
        state: {
          ...setup,
          agentPicker: {
            boardIndex: setup.activeBoardIndex,
            roleIndex: setup.focusedRow,
            selectedIndex: curIdx,
            scrollOffset: 0,
          },
          modelPicker: null,
          thinkingPicker: null,
        },
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'model' && currentRole.agent !== null) {
      return {
        state: openModelPickerForRole(setup, setup.focusedRow),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'thinking' && currentRole.agent !== null) {
      return {
        state: openThinkingPickerForRole(setup, setup.focusedRow),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'worktree' && currentRole.agent !== null && setup.isGitRepo) {
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, worktree: !r.worktree } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }

    if (setup.focusedCol === 'concurrency' && currentRole.agent !== null) {
      const nextConc =
        currentRole.maxConcurrency >= RUNNER_SETUP_MAX_CONCURRENCY
          ? RUNNER_SETUP_MIN_CONCURRENCY
          : currentRole.maxConcurrency + 1
      return {
        state: updateActiveBoardDraft(setup, (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.focusedRow ? { ...r, maxConcurrency: nextConc } : r,
          ),
        })),
        action: { type: 'none' },
      }
    }
  }

  return { state: setup, action: { type: 'none' } }
}

function rectContains(rect: RunnerSetupRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
}

export function handleRunnerSetupMouse(
  setup: RunnerSetupState,
  event: TuiMouseEvent,
  hitMap: RunnerSetupHitMap,
): { state: RunnerSetupState; action: RunnerSetupAction; handled: boolean } {
  if (event.type !== 'click' || event.button !== 'left') {
    return { state: setup, action: { type: 'none' }, handled: false }
  }

  if (setup.confirmMissingBinaries) {
    return { state: setup, action: { type: 'none' }, handled: true }
  }

  if (setup.agentPicker && hitMap.agentPickerRows) {
    const hitChoice = hitMap.agentPickerRows.find((r) => rectContains(r.rect, event.x, event.y))
    if (hitChoice) {
      const chosen = setup.agentChoices[hitChoice.choiceIndex] ?? null
      const currentRoleDraft = setup.roles[setup.agentPicker.roleIndex]
      const changed = currentRoleDraft ? updateRoleWithAgentChange(currentRoleDraft, chosen) : null
      const nextState = updateActiveBoardDraft(
        {
          ...setup,
          agentPicker: null,
          validationNotice: changed?.notice ?? null,
        },
        (board) => ({
          ...board,
          roles: board.roles.map((r, i) =>
            i === setup.agentPicker!.roleIndex && changed ? changed.nextRole : r,
          ),
        }),
      )
      return { state: nextState, action: { type: 'none' }, handled: true }
    }
    return {
      state: { ...setup, agentPicker: null },
      action: { type: 'none' },
      handled: true,
    }
  }

  if (setup.modelPicker && hitMap.modelPickerRows) {
    const hitItem = hitMap.modelPickerRows.find((r) => rectContains(r.rect, event.x, event.y))
    if (hitItem) {
      const items = buildModelPickerItems(setup, setup.modelPicker)
      const chosen = items[hitItem.itemIndex]
      if (chosen) {
        return {
          state: applyRoleModel(setup, setup.modelPicker.roleIndex, chosen.id),
          action: { type: 'none' },
          handled: true,
        }
      }
    }
    return {
      state: { ...setup, modelPicker: null },
      action: { type: 'none' },
      handled: true,
    }
  }

  if (setup.thinkingPicker && hitMap.thinkingPickerRows) {
    const hitChoice = hitMap.thinkingPickerRows.find((r) => rectContains(r.rect, event.x, event.y))
    if (hitChoice) {
      const choices = getThinkingChoicesForRole(setup.thinkingPicker.agent)
      const chosen = choices[hitChoice.choiceIndex] ?? null
      return {
        state: applyRoleThinking(setup, setup.thinkingPicker.roleIndex, chosen),
        action: { type: 'none' },
        handled: true,
      }
    }
    return {
      state: { ...setup, thinkingPicker: null },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Board tab strip click
  const hitTab = hitMap.boardTabs.find((t) => rectContains(t.rect, event.x, event.y))
  if (hitTab) {
    return {
      state: switchBoardTab(setup, hitTab.boardIndex),
      action: { type: 'none' },
      handled: true,
    }
  }

  // Per-board enabled toggle click
  if (hitMap.boardEnabledRect && rectContains(hitMap.boardEnabledRect, event.x, event.y)) {
    const next = toggleBoardEnabled({
      ...setup,
      focusedRow: RUNNER_SETUP_BOARD_ENABLED_ROW,
      focusedCol: 'enabled',
    })
    return { state: next, action: { type: 'none' }, handled: true }
  }

  // Role row click
  for (const rowHit of hitMap.roleRows) {
    if (!rectContains(rowHit.rowRect, event.x, event.y)) {
      continue
    }
    const roleDraft = setup.roles[rowHit.roleIndex]
    if (!roleDraft) {
      continue
    }
    if (rowHit.enabledRect && rectContains(rowHit.enabledRect, event.x, event.y)) {
      return {
        state: toggleRoleEnabled(
          { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'enabled' },
          rowHit.roleIndex,
        ),
        action: { type: 'none' },
        handled: true,
      }
    }
    if (rowHit.agentRect && rectContains(rowHit.agentRect, event.x, event.y)) {
      const curIdx = Math.max(0, setup.agentChoices.indexOf(roleDraft.agent))
      return {
        state: {
          ...setup,
          focusedRow: rowHit.roleIndex,
          focusedCol: 'agent',
          agentPicker: {
            boardIndex: setup.activeBoardIndex,
            roleIndex: rowHit.roleIndex,
            selectedIndex: curIdx,
            scrollOffset: 0,
          },
          modelPicker: null,
          thinkingPicker: null,
        },
        action: { type: 'none' },
        handled: true,
      }
    }
    if (
      roleDraft.agent !== null &&
      rowHit.modelRect &&
      rectContains(rowHit.modelRect, event.x, event.y)
    ) {
      return {
        state: openModelPickerForRole(setup, rowHit.roleIndex),
        action: { type: 'none' },
        handled: true,
      }
    }
    if (
      roleDraft.agent !== null &&
      rowHit.thinkingRect &&
      rectContains(rowHit.thinkingRect, event.x, event.y)
    ) {
      return {
        state: openThinkingPickerForRole(setup, rowHit.roleIndex),
        action: { type: 'none' },
        handled: true,
      }
    }
    if (roleDraft.agent !== null) {
      const concDelta: 1 | -1 | 0 =
        rowHit.concurrencyDecrementRect &&
        rectContains(rowHit.concurrencyDecrementRect, event.x, event.y)
          ? -1
          : rowHit.concurrencyIncrementRect &&
              rectContains(rowHit.concurrencyIncrementRect, event.x, event.y)
            ? 1
            : 0
      if (concDelta !== 0) {
        const nextConc = Math.max(
          RUNNER_SETUP_MIN_CONCURRENCY,
          Math.min(RUNNER_SETUP_MAX_CONCURRENCY, roleDraft.maxConcurrency + concDelta),
        )
        return {
          state: updateActiveBoardDraft(
            { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'concurrency' },
            (board) => ({
              ...board,
              roles: board.roles.map((r, i) =>
                i === rowHit.roleIndex ? { ...r, maxConcurrency: nextConc } : r,
              ),
            }),
          ),
          action: { type: 'none' },
          handled: true,
        }
      }
      if (rowHit.concurrencyRect && rectContains(rowHit.concurrencyRect, event.x, event.y)) {
        return {
          state: { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'concurrency' },
          action: { type: 'none' },
          handled: true,
        }
      }
    }
    if (
      setup.isGitRepo &&
      rowHit.worktreeRect &&
      roleDraft.agent !== null &&
      rectContains(rowHit.worktreeRect, event.x, event.y)
    ) {
      return {
        state: updateActiveBoardDraft(
          { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'worktree' },
          (board) => ({
            ...board,
            roles: board.roles.map((r, i) =>
              i === rowHit.roleIndex ? { ...r, worktree: !r.worktree } : r,
            ),
          }),
        ),
        action: { type: 'none' },
        handled: true,
      }
    }
    return {
      state: { ...setup, focusedRow: rowHit.roleIndex, focusedCol: 'enabled' },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Permissions row click
  if (hitMap.permissionsRect && rectContains(hitMap.permissionsRect, event.x, event.y)) {
    const nextPerm: AgentPermissionMode = setup.permissions === 'auto' ? 'prompt' : 'auto'
    return {
      state: {
        ...setup,
        focusedRow: getPermissionsRow(setup),
        focusedCol: 'enabled',
        permissions: nextPerm,
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  // Global max concurrency row click
  const globalConcDelta: 1 | -1 | 0 =
    hitMap.globalConcurrencyDecrementRect &&
    rectContains(hitMap.globalConcurrencyDecrementRect, event.x, event.y)
      ? -1
      : hitMap.globalConcurrencyIncrementRect &&
          rectContains(hitMap.globalConcurrencyIncrementRect, event.x, event.y)
        ? 1
        : 0
  if (globalConcDelta !== 0) {
    return {
      state: {
        ...setup,
        focusedRow: getGlobalConcurrencyRow(setup),
        focusedCol: 'enabled',
        globalMaxConcurrency: adjustGlobalConcurrency(setup.globalMaxConcurrency, globalConcDelta),
      },
      action: { type: 'none' },
      handled: true,
    }
  }
  if (
    hitMap.globalConcurrencyRect &&
    rectContains(hitMap.globalConcurrencyRect, event.x, event.y)
  ) {
    return {
      state: {
        ...setup,
        focusedRow: getGlobalConcurrencyRow(setup),
        focusedCol: 'enabled',
      },
      action: { type: 'none' },
      handled: true,
    }
  }

  return { state: setup, action: { type: 'none' }, handled: true }
}
