import { decodePrintableKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { isThinkingLevelValidForAgent } from './agent-models'
import { TUI_AGENT_PICKER_DIALOG_MAX_WIDTH, computeFloatingDialogLayout } from './tui-layout'
import { clampLine, padVisible, truncateSafe } from './tui-runner-setup-chrome'
import {
  buildModelPickerItems,
  getThinkingChoicesForRole,
  updateActiveBoardDraft,
  type RunnerSetupAction,
  type RunnerSetupRect,
  type RunnerSetupRoleDraft,
  type RunnerSetupState,
} from './tui-runner-setup-state'
import type { TuiPalette } from './tui-theme'

export function updateRoleWithAgentChange(
  role: RunnerSetupRoleDraft,
  nextAgent: string | null,
): { nextRole: RunnerSetupRoleDraft; notice: string | null } {
  if (nextAgent === null) {
    return {
      nextRole: { ...role, agent: null, enabled: false },
      notice: null,
    }
  }
  const prevAgent = role.agent
  const switchedDifferentAgent = prevAgent !== null && prevAgent !== nextAgent
  let nextModel = role.model
  let nextThinking = role.thinking
  let notice: string | null = null

  if (switchedDifferentAgent) {
    nextModel = undefined
    if (nextThinking && !isThinkingLevelValidForAgent(nextAgent, nextThinking)) {
      notice = `Reset ${role.role} thinking ("${nextThinking}" is not supported by ${nextAgent}).`
      nextThinking = undefined
    }
  }

  const nextRole: RunnerSetupRoleDraft = {
    role: role.role,
    enabled: role.enabled,
    agent: nextAgent,
    ...(nextModel ? { model: nextModel } : {}),
    ...(nextThinking ? { thinking: nextThinking } : {}),
    maxConcurrency: role.maxConcurrency,
    worktree: role.worktree,
    ...(role.wasConfigured !== undefined ? { wasConfigured: role.wasConfigured } : {}),
  }
  return { nextRole, notice }
}

export function applyRoleModel(
  setup: RunnerSetupState,
  roleIdx: number,
  modelId: string | null,
): RunnerSetupState {
  const normalized = modelId?.trim() || undefined
  return updateActiveBoardDraft(
    {
      ...setup,
      modelPicker: null,
      validationNotice: null,
    },
    (board) => ({
      ...board,
      roles: board.roles.map((r, i) => {
        if (i !== roleIdx) {
          return r
        }
        const { model: _oldModel, ...rest } = r
        return normalized ? { ...rest, model: normalized } : rest
      }),
    }),
  )
}

export function applyRoleThinking(
  setup: RunnerSetupState,
  roleIdx: number,
  thinkingLevel: string | null,
): RunnerSetupState {
  const normalized = thinkingLevel?.trim() || undefined
  const targetRole = setup.roles[roleIdx]
  const opencodeHint =
    normalized && targetRole?.agent === 'opencode' && !targetRole.model?.trim()
      ? `OpenCode applies #${normalized} only when a provider/model is also selected for ${targetRole.role}.`
      : null
  return updateActiveBoardDraft(
    {
      ...setup,
      thinkingPicker: null,
      validationNotice: opencodeHint,
    },
    (board) => ({
      ...board,
      roles: board.roles.map((r, i) => {
        if (i !== roleIdx) {
          return r
        }
        const { thinking: _oldThinking, ...rest } = r
        return normalized ? { ...rest, thinking: normalized } : rest
      }),
    }),
  )
}

export function openModelPickerForRole(setup: RunnerSetupState, roleIdx: number): RunnerSetupState {
  const roleDraft = setup.roles[roleIdx]
  if (!roleDraft || roleDraft.agent === null) {
    return setup
  }
  const initialPicker = {
    boardIndex: setup.activeBoardIndex,
    roleIndex: roleIdx,
    agent: roleDraft.agent,
    query: '',
    selectedIndex: 0,
    scrollOffset: 0,
  }
  const items = buildModelPickerItems(setup, initialPicker)
  const currentId = roleDraft.model?.trim() || null
  const matchedIdx = items.findIndex((item) => item.id === currentId)
  return {
    ...setup,
    focusedRow: roleIdx,
    focusedCol: 'model',
    agentPicker: null,
    thinkingPicker: null,
    modelPicker: {
      ...initialPicker,
      selectedIndex: matchedIdx >= 0 ? matchedIdx : 0,
    },
  }
}

export function openThinkingPickerForRole(
  setup: RunnerSetupState,
  roleIdx: number,
): RunnerSetupState {
  const roleDraft = setup.roles[roleIdx]
  if (!roleDraft || roleDraft.agent === null) {
    return setup
  }
  const choices = getThinkingChoicesForRole(roleDraft.agent)
  const currentVal = roleDraft.thinking?.trim() || null
  const matchedIdx = choices.indexOf(currentVal)
  return {
    ...setup,
    focusedRow: roleIdx,
    focusedCol: 'thinking',
    agentPicker: null,
    modelPicker: null,
    thinkingPicker: {
      boardIndex: setup.activeBoardIndex,
      roleIndex: roleIdx,
      agent: roleDraft.agent,
      selectedIndex: matchedIdx >= 0 ? matchedIdx : 0,
      scrollOffset: 0,
    },
  }
}

function extractPrintableModelChar(key: string): string | undefined {
  const decoded = decodePrintableKey(key)
  if (decoded && decoded.length === 1 && decoded >= ' ' && decoded !== '\u007f') {
    return decoded
  }
  if (key.length === 1 && key >= ' ' && key !== '\u007f') {
    return key
  }
  return undefined
}

export function handleModelPickerKey(
  setup: RunnerSetupState,
  key: string,
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const picker = setup.modelPicker
  if (!picker) {
    return { state: setup, action: { type: 'none' } }
  }
  const items = buildModelPickerItems(setup, picker)
  if (key === '\u001b') {
    return { state: { ...setup, modelPicker: null }, action: { type: 'none' } }
  }
  if (key === '\u001b[B' || key === '\u001bOB') {
    const nextIdx = items.length > 0 ? Math.min(items.length - 1, picker.selectedIndex + 1) : 0
    return {
      state: { ...setup, modelPicker: { ...picker, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }
  if (key === '\u001b[A' || key === '\u001bOA') {
    const nextIdx = Math.max(0, picker.selectedIndex - 1)
    return {
      state: { ...setup, modelPicker: { ...picker, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }
  if (key === '\r' || key === '\n') {
    const chosen = items[picker.selectedIndex] ?? items[0]
    const nextModel = chosen ? chosen.id : picker.query.trim() || null
    return {
      state: applyRoleModel(setup, picker.roleIndex, nextModel),
      action: { type: 'none' },
    }
  }
  if (key === '\u007f' || key === '\b') {
    const nextQuery = picker.query.slice(0, -1)
    return {
      state: {
        ...setup,
        modelPicker: { ...picker, query: nextQuery, selectedIndex: 0, scrollOffset: 0 },
      },
      action: { type: 'none' },
    }
  }
  if (key === '\u0015') {
    return {
      state: {
        ...setup,
        modelPicker: { ...picker, query: '', selectedIndex: 0, scrollOffset: 0 },
      },
      action: { type: 'none' },
    }
  }
  const ch = extractPrintableModelChar(key)
  if (ch && ch !== ' ') {
    const nextQuery = `${picker.query}${ch}`
    return {
      state: {
        ...setup,
        modelPicker: { ...picker, query: nextQuery, selectedIndex: 0, scrollOffset: 0 },
      },
      action: { type: 'none' },
    }
  }
  return { state: setup, action: { type: 'none' } }
}

export function handleThinkingPickerKey(
  setup: RunnerSetupState,
  key: string,
): { state: RunnerSetupState; action: RunnerSetupAction } {
  const picker = setup.thinkingPicker
  if (!picker) {
    return { state: setup, action: { type: 'none' } }
  }
  const choices = getThinkingChoicesForRole(picker.agent)
  if (key === '\u001b') {
    return { state: { ...setup, thinkingPicker: null }, action: { type: 'none' } }
  }
  if (key === 'j' || key === '\u001b[B' || key === '\u001bOB') {
    const nextIdx = choices.length > 0 ? Math.min(choices.length - 1, picker.selectedIndex + 1) : 0
    return {
      state: { ...setup, thinkingPicker: { ...picker, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }
  if (key === 'k' || key === '\u001b[A' || key === '\u001bOA') {
    const nextIdx = Math.max(0, picker.selectedIndex - 1)
    return {
      state: { ...setup, thinkingPicker: { ...picker, selectedIndex: nextIdx } },
      action: { type: 'none' },
    }
  }
  if (key === '\r' || key === '\n' || key === ' ') {
    const chosen = choices[picker.selectedIndex] ?? null
    return {
      state: applyRoleThinking(setup, picker.roleIndex, chosen),
      action: { type: 'none' },
    }
  }
  return { state: setup, action: { type: 'none' } }
}

export function renderInlineSelectorCell(options: {
  value?: string | undefined
  defaultLabel?: string
  palette: TuiPalette
  maxWidth: number
  focused: boolean
  dimmed: boolean
}): string {
  const { palette, maxWidth, focused, dimmed } = options
  const defaultLabel = options.defaultLabel ?? '(default)'
  const rawValue = options.value?.trim()
  const isDefault = !rawValue
  const text = rawValue || defaultLabel

  const left = focused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const right = focused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const innerBudget = Math.max(2, Math.floor(maxWidth) - 4)
  const clipped = visibleWidth(text) > innerBudget ? truncateSafe(text, innerBudget) : text

  const styled = isDefault
    ? focused
      ? palette.boldPaper(clipped)
      : palette.slate(clipped)
    : dimmed
      ? focused
        ? palette.paper(clipped)
        : palette.slate(clipped)
      : focused
        ? palette.boldTeal(clipped)
        : palette.paper(clipped)

  return `${left}${styled}${right}`
}

export function renderModelPickerOverlay(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
  viewportWidth = width,
): { lines: string[]; pickerRows: Array<{ itemIndex: number; rect: RunnerSetupRect }> } {
  const picker = setup.modelPicker
  if (!picker || height <= 0) {
    return { lines: [], pickerRows: [] }
  }

  const roleDraft = setup.roles[picker.roleIndex]
  const roleName = roleDraft?.role ?? 'role'
  const currentModel = roleDraft?.model?.trim() || null
  const catalog = setup.modelCatalogs[picker.agent]
  const items = buildModelPickerItems(setup, picker)
  const statusHint =
    catalog?.status === 'loading'
      ? 'Discovering installed models…'
      : catalog?.status === 'error'
        ? 'Live model list unavailable — type any model ID or pick (default)'
        : picker.agent === 'opencode'
          ? 'Format: provider/model (e.g. openai/gpt-6.1-sol)'
          : null

  // Reserve 2 rows inside dialog above the list (query input + divider/status)
  const headerOverhead = statusHint ? 2 : 1
  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: height,
    maxWidth: TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
    contentRowCount: Math.max(1, items.length) + headerOverhead,
    originY,
  })
  const { innerWidth, leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } =
    layout
  const listBudget = Math.max(1, layout.visibleContentRows - headerOverhead)
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)

  let start = picker.scrollOffset
  if (picker.selectedIndex < start) {
    start = picker.selectedIndex
  } else if (picker.selectedIndex >= start + listBudget) {
    start = picker.selectedIndex - listBudget + 1
  }
  start = Math.max(0, Math.min(Math.max(0, items.length - listBudget), start))

  const title = `Select Model · ${roleName} (${picker.agent})`
  const hint = innerWidth >= 54 ? 'Type custom · ↑/↓ · Enter · Esc' : 'Enter/Esc'
  const showHint = innerWidth >= visibleWidth(title) + visibleWidth(hint) + 8
  const lines: string[] = []
  const pickerRows: Array<{ itemIndex: number; rect: RunnerSetupRect }> = []

  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleWidth(title) - visibleWidth(hint) - 6)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}${rightPad}`,
        width,
      ),
    )
  } else {
    const clipped = truncateToWidth(title, Math.max(4, innerWidth - 4), '…')
    const fill = Math.max(0, innerWidth - visibleWidth(clipped) - 3)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}${rightPad}`,
        width,
      ),
    )
  }

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  // Input / filter row
  const promptPrefix = ` ${palette.slate('Model:')} `
  const inputVal = picker.query
    ? `${palette.boldPaper(picker.query)}${palette.boldOrange('▏')}`
    : palette.slate('type to filter or enter custom model ID')
  const inputLine = padVisible(`${promptPrefix}${inputVal}`, innerWidth)
  lines.push(`${leftPad}${palette.border('│')}${inputLine}${palette.border('│')}${rightPad}`)

  if (statusHint && layout.visibleContentRows >= 2) {
    const statusStyled =
      catalog?.status === 'error'
        ? palette.amber(` ${truncateSafe(statusHint, Math.max(1, innerWidth - 2))}`)
        : palette.slate(` ${truncateSafe(statusHint, Math.max(1, innerWidth - 2))}`)
    lines.push(
      `${leftPad}${palette.border('│')}${padVisible(statusStyled, innerWidth)}${palette.border('│')}${rightPad}`,
    )
  }

  for (let i = 0; i < listBudget; i++) {
    const itemIdx = start + i
    const item = items[itemIdx]
    if (!item) {
      lines.push(innerBlankRow)
      continue
    }

    const selected = itemIdx === picker.selectedIndex
    const isCurrent = item.id === currentModel
    const cursor = selected ? palette.boldOrange('▸ ') : '  '
    const currentMark = isCurrent ? palette.teal(' ✓') : ''

    let rowContent: string
    if (item.kind === 'default') {
      const label = selected ? palette.boldPaper(item.label) : palette.slate(item.label)
      const detail = item.detail ? `  ${palette.slate(item.detail)}` : ''
      rowContent = ` ${cursor}${label}${currentMark}${detail}`
    } else if (item.kind === 'custom') {
      const label = selected
        ? palette.boldTeal(`Use custom: ${item.label}`)
        : palette.teal(`Use custom: ${item.label}`)
      rowContent = ` ${cursor}${label}`
    } else {
      const label = selected ? palette.boldPaper(item.label) : palette.paper(item.label)
      const detail = item.detail && innerWidth >= 42 ? `  ${palette.slate(item.detail)}` : ''
      rowContent = ` ${cursor}${label}${currentMark}${detail}`
    }

    const rowY = originY + lines.length
    pickerRows.push({
      itemIndex: itemIdx,
      rect: { x: leftMargin + 1, y: rowY, width: innerWidth, height: 1 },
    })

    const fitted = padVisible(rowContent, innerWidth)
    const painted = selected ? palette.paintRowSurface(fitted, innerWidth) : fitted
    lines.push(`${leftPad}${palette.border('│')}${painted}${palette.border('│')}${rightPad}`)
  }

  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (boxHeight >= 2) {
    lines.push(`${leftPad}${palette.border(`└${'─'.repeat(innerWidth)}┘`)}${rightPad}`)
  }

  for (let i = 0; i < bottomMargin; i++) {
    lines.push(' '.repeat(width))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  return { lines: lines.slice(0, height), pickerRows }
}

export function renderThinkingPickerOverlay(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
  viewportWidth = width,
): { lines: string[]; pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> } {
  const picker = setup.thinkingPicker
  if (!picker || height <= 0) {
    return { lines: [], pickerRows: [] }
  }

  const roleDraft = setup.roles[picker.roleIndex]
  const roleName = roleDraft?.role ?? 'role'
  const currentThinking = roleDraft?.thinking?.trim() || null
  const choices = getThinkingChoicesForRole(picker.agent)
  const opencodeNoModelNote =
    picker.agent === 'opencode' && !roleDraft?.model?.trim()
      ? 'OpenCode applies #<variant> when a provider/model is also selected'
      : null
  const headerOverhead = opencodeNoModelNote ? 1 : 0

  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: height,
    maxWidth: TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
    contentRowCount: Math.max(1, choices.length) + headerOverhead,
    originY,
  })
  const { innerWidth, leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } =
    layout
  const listBudget = Math.max(1, layout.visibleContentRows - headerOverhead)
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)

  let start = picker.scrollOffset
  if (picker.selectedIndex < start) {
    start = picker.selectedIndex
  } else if (picker.selectedIndex >= start + listBudget) {
    start = picker.selectedIndex - listBudget + 1
  }
  start = Math.max(0, Math.min(Math.max(0, choices.length - listBudget), start))

  const title = `Select Thinking · ${roleName} (${picker.agent})`
  const hint = innerWidth >= 48 ? 'Enter pick · Esc back' : 'Enter/Esc'
  const showHint = innerWidth >= visibleWidth(title) + visibleWidth(hint) + 8
  const lines: string[] = []
  const pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> = []

  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleWidth(title) - visibleWidth(hint) - 6)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}${rightPad}`,
        width,
      ),
    )
  } else {
    const clipped = truncateToWidth(title, Math.max(4, innerWidth - 4), '…')
    const fill = Math.max(0, innerWidth - visibleWidth(clipped) - 3)
    lines.push(
      clampLine(
        `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}${rightPad}`,
        width,
      ),
    )
  }

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (opencodeNoModelNote && layout.visibleContentRows >= 2) {
    const noteStyled = palette.amber(
      ` ${truncateSafe(opencodeNoModelNote, Math.max(1, innerWidth - 2))}`,
    )
    lines.push(
      `${leftPad}${palette.border('│')}${padVisible(noteStyled, innerWidth)}${palette.border('│')}${rightPad}`,
    )
  }

  for (let i = 0; i < listBudget; i++) {
    const choiceIdx = start + i
    if (choiceIdx >= choices.length) {
      lines.push(innerBlankRow)
      continue
    }

    const level = choices[choiceIdx] ?? null
    const selected = choiceIdx === picker.selectedIndex
    const isCurrent = level === currentThinking
    const cursor = selected ? palette.boldOrange('▸ ') : '  '
    const currentMark = isCurrent ? palette.teal(' ✓') : ''

    let rowContent: string
    if (level === null) {
      const label = selected ? palette.boldPaper('(default)') : palette.slate('(default)')
      const badge = palette.slate('inherit agent default')
      rowContent = ` ${cursor}${label}${currentMark}  ${badge}`
    } else {
      const label = selected ? palette.boldPaper(level) : palette.paper(level)
      rowContent = ` ${cursor}${label}${currentMark}`
    }

    const rowY = originY + lines.length
    pickerRows.push({
      choiceIndex: choiceIdx,
      rect: { x: leftMargin + 1, y: rowY, width: innerWidth, height: 1 },
    })

    const fitted = padVisible(rowContent, innerWidth)
    const painted = selected ? palette.paintRowSurface(fitted, innerWidth) : fitted
    lines.push(`${leftPad}${palette.border('│')}${painted}${palette.border('│')}${rightPad}`)
  }

  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  if (boxHeight >= 2) {
    lines.push(`${leftPad}${palette.border(`└${'─'.repeat(innerWidth)}┘`)}${rightPad}`)
  }

  for (let i = 0; i < bottomMargin; i++) {
    lines.push(' '.repeat(width))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  return { lines: lines.slice(0, height), pickerRows }
}
