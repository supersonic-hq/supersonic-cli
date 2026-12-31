import { stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { LOCAL_CONFIG_FILENAME, type AgentPermissionMode } from './config'
import { TUI_AGENT_PICKER_DIALOG_MAX_WIDTH, computeFloatingDialogLayout } from './tui-layout'
import {
  RUNNER_SETUP_BOARD_ENABLED_ROW,
  RUNNER_SETUP_BOARD_TABS_ROW,
  isBoardDraftActivelyWatched,
  type DetectedAgentOption,
  type RunnerSetupBoardTabHitTarget,
  type RunnerSetupRect,
  type RunnerSetupState,
} from './tui-runner-setup-state'
import type { TuiPalette } from './tui-theme'

export function truncateSafe(text: string, maxWidth: number): string {
  const truncated = truncateToWidth(text, maxWidth, '…')
  return text.includes('\u001b') ? truncated : stripTerminalSequences(truncated)
}

export function clampLine(line: string, width: number): string {
  const safeWidth = Math.max(1, Math.floor(width))
  return visibleWidth(line) > safeWidth ? truncateSafe(line, safeWidth) : line
}

export function padVisible(text: string, width: number): string {
  const safeWidth = Math.max(0, Math.floor(width))
  const clipped = visibleWidth(text) > safeWidth ? truncateSafe(text, safeWidth) : text
  const vis = visibleWidth(clipped)
  return vis < safeWidth ? `${clipped}${' '.repeat(safeWidth - vis)}` : clipped
}

export function renderHorizontalRule(width: number, palette: TuiPalette, label?: string): string {
  const safeWidth = Math.max(1, Math.floor(width))
  if (!label) {
    return palette.border('─'.repeat(safeWidth))
  }
  const clippedLabel =
    visibleWidth(label) > Math.max(1, safeWidth - 6)
      ? truncateToWidth(label, Math.max(1, safeWidth - 6), '…')
      : label
  const prefix = `${palette.border('── ')}${palette.boldPaper(clippedLabel)}${palette.border(' ')}`
  const rem = Math.max(0, safeWidth - visibleWidth(prefix))
  return `${prefix}${palette.border('─'.repeat(rem))}`
}

export function formatPermissionsLabel(mode: AgentPermissionMode): string {
  return mode === 'auto' ? 'full-auto' : 'prompt'
}

export function formatGlobalConcurrencyLabel(cap: number | null): string {
  return cap === null ? 'unlimited' : String(cap)
}

export function makeStepperArrowRects(
  leftArrowX: number,
  valueWidth: number,
  y: number,
  lineWidth: number,
): { decrementRect?: RunnerSetupRect; incrementRect?: RunnerSetupRect } {
  const clip = (x: number, w: number): RunnerSetupRect | undefined => {
    const start = Math.max(0, x)
    const end = Math.min(lineWidth, x + w)
    return end > start ? { x: start, y, width: end - start, height: 1 } : undefined
  }
  const decrementRect = clip(leftArrowX, 2) // "◀ "
  const incrementRect = clip(leftArrowX + 2 + valueWidth, 2) // " ▶"
  return {
    ...(decrementRect ? { decrementRect } : {}),
    ...(incrementRect ? { incrementRect } : {}),
  }
}

export function formatAgentInlineBadge(
  agentId: string | null,
  agents: readonly DetectedAgentOption[],
  palette: TuiPalette,
  compact: boolean,
  dimmed = false,
): string {
  if (agentId === null) {
    return ''
  }
  const meta = agents.find((a) => a.id === agentId)
  if (!meta) {
    return palette.slate('(custom)')
  }
  const tone = (text: string, colorFn: (s: string) => string) =>
    dimmed ? palette.slate(text) : colorFn(text)
  if (meta.isCustom) {
    return meta.installed
      ? tone(compact ? '✓' : 'custom ✓', palette.teal)
      : tone(compact ? '! missing' : '! not on PATH', palette.amber)
  }
  if (meta.installed && meta.mcpConfigured) {
    return tone(compact ? '(MCP ✓)' : 'MCP ✓', palette.teal)
  }
  if (meta.installed) {
    if (meta.id === 'pi') {
      return tone(compact ? '(CLI ✓)' : 'CLI ✓', palette.teal)
    }
    return tone(compact ? '(no MCP)' : 'installed · no MCP', palette.amber)
  }
  return tone(compact ? '! missing' : '! not on PATH', palette.amber)
}

export function renderAgentSelectorValue(options: {
  agent: string | null
  model?: string | undefined
  agents: readonly DetectedAgentOption[]
  palette: TuiPalette
  maxWidth: number
  focused: boolean
  dimmed: boolean
  compact: boolean
}): string {
  const { agent, agents, palette, maxWidth, focused, dimmed, compact } = options
  const isSkipped = agent === null
  const agentText = agent ?? 'skip'
  const modelText = isSkipped ? undefined : options.model?.trim() || undefined
  const arrowsLeft = focused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const arrowsRight = focused ? palette.boldOrange(' ▶') : palette.slate(' ▶')

  const styleAgent = (text: string) =>
    isSkipped
      ? focused
        ? palette.boldPaper(text)
        : palette.slate(text)
      : dimmed
        ? focused
          ? palette.paper(text)
          : palette.slate(text)
        : focused
          ? palette.boldTeal(text)
          : palette.paper(text)

  const styleModel = (text: string) =>
    !dimmed && focused ? palette.paper(text) : palette.slate(text)

  const primaryBadge = formatAgentInlineBadge(agent, agents, palette, compact, dimmed)
  if (!modelText) {
    return `${arrowsLeft}${styleAgent(agentText)}${arrowsRight}${primaryBadge ? ` ${primaryBadge}` : ''}`
  }

  const safeMaxWidth = Math.max(8, Math.floor(maxWidth))
  const arrowWidth = 4 // "◀ " + " ▶"
  const sepPlain = ' · '
  const sepWidth = visibleWidth(sepPlain)
  const agentWidth = visibleWidth(agentText)
  const modelWidth = visibleWidth(modelText)

  const buildWithBadge = (
    badgeStr: string,
    displayAgent: string,
    displayModel?: string,
  ): string => {
    const modelPart = displayModel ? `${palette.slate(sepPlain)}${styleModel(displayModel)}` : ''
    return `${arrowsLeft}${styleAgent(displayAgent)}${modelPart}${arrowsRight}${badgeStr ? ` ${badgeStr}` : ''}`
  }

  const primaryBadgeW = primaryBadge ? 1 + visibleWidth(primaryBadge) : 0
  if (arrowWidth + agentWidth + sepWidth + modelWidth + primaryBadgeW <= safeMaxWidth) {
    return buildWithBadge(primaryBadge, agentText, modelText)
  }

  const modelBudgetWithPrimary = safeMaxWidth - arrowWidth - primaryBadgeW - agentWidth - sepWidth
  if (modelBudgetWithPrimary >= 4) {
    return buildWithBadge(primaryBadge, agentText, truncateSafe(modelText, modelBudgetWithPrimary))
  }

  if (!compact) {
    const compactBadge = formatAgentInlineBadge(agent, agents, palette, true, dimmed)
    const compactBadgeW = compactBadge ? 1 + visibleWidth(compactBadge) : 0
    const modelBudgetWithCompact = safeMaxWidth - arrowWidth - compactBadgeW - agentWidth - sepWidth
    if (modelBudgetWithCompact >= 4) {
      return buildWithBadge(
        compactBadge,
        agentText,
        truncateSafe(modelText, modelBudgetWithCompact),
      )
    }
  }

  const innerBudget = Math.max(1, safeMaxWidth - arrowWidth)
  const modelBudgetNoBadge = innerBudget - agentWidth - sepWidth
  if (modelBudgetNoBadge >= 2) {
    return buildWithBadge('', agentText, truncateSafe(modelText, modelBudgetNoBadge))
  }

  const combined = truncateSafe(`${agentText}${sepPlain}${modelText}`, innerBudget)
  return `${arrowsLeft}${styleAgent(combined)}${arrowsRight}`
}

export function formatDetectedAgentsSummary(
  agents: readonly DetectedAgentOption[],
  width: number,
  palette: TuiPalette,
): string {
  const installed = agents.filter((a) => a.installed)
  const missingCount = agents.length - installed.length

  if (installed.length === 0) {
    const text = `Detected: 0 installed · ${String(missingCount)} not on PATH`
    return clampLine(palette.amber(text), width)
  }

  const parts: string[] = []
  for (const agent of installed) {
    parts.push(`${palette.paper(agent.id)} ${palette.teal('✓')}`)
  }
  if (missingCount > 0) {
    const suffix =
      width >= 56 ? `${String(missingCount)} not on PATH` : `${String(missingCount)} missing`
    parts.push(palette.slate(suffix))
  }

  const sep = palette.slate(' · ')
  const prefix = palette.slate('Detected: ')
  const full = `${prefix}${parts.join(sep)}`
  if (visibleWidth(full) <= width) {
    return full
  }

  const compactParts: string[] = []
  let remainingInstalled = installed.length
  for (const agent of installed) {
    const candidate = `${palette.paper(agent.id)} ${palette.teal('✓')}`
    const nextParts = [...compactParts, candidate]
    remainingInstalled -= 1
    const tailParts: string[] = []
    if (remainingInstalled > 0) {
      tailParts.push(palette.slate(`+${String(remainingInstalled)}`))
    }
    if (missingCount > 0) {
      tailParts.push(palette.slate(`${String(missingCount)} missing`))
    }
    const trial = `${prefix}${[...nextParts, ...tailParts].join(sep)}`
    if (visibleWidth(trial) <= width) {
      compactParts.push(candidate)
    } else {
      break
    }
  }

  if (compactParts.length > 0) {
    const omitted = installed.length - compactParts.length
    const tail: string[] = []
    if (omitted > 0) {
      tail.push(palette.slate(`+${String(omitted)}`))
    }
    if (missingCount > 0) {
      tail.push(palette.slate(`${String(missingCount)} missing`))
    }
    return clampLine(`${prefix}${[...compactParts, ...tail].join(sep)}`, width)
  }

  return clampLine(
    `${prefix}${palette.teal(`${String(installed.length)} installed`)}${missingCount > 0 ? `${sep}${palette.slate(`${String(missingCount)} missing`)}` : ''}`,
    width,
  )
}

function renderBoardTabStrip(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
  y: number,
): { line: string; tabs: RunnerSetupBoardTabHitTarget[] } {
  const isTabRowFocused = setup.focusedRow === RUNNER_SETUP_BOARD_TABS_ROW
  const activeIdx = setup.activeBoardIndex

  const formattedTabs = setup.boards.map((board, idx) => {
    const isActive = idx === activeIdx
    const isWatched = isBoardDraftActivelyWatched(board)
    const label = board.boardKey || board.boardName
    const dotPlain = palette.enabled ? (isWatched ? '●' : '○') : isWatched ? '*' : 'o'
    const plain = `[${dotPlain} ${label}]`
    let styled: string
    if (!palette.enabled) {
      styled = isActive ? `>[${dotPlain} ${label}]<` : plain
    } else if (isActive) {
      const dotStyled = isWatched ? palette.boldTeal('●') : palette.slate('○')
      const bracketStyled = isTabRowFocused ? palette.boldOrange : palette.orange
      styled = `${bracketStyled('[')}${dotStyled} ${palette.underline(palette.boldPaper(label))}${bracketStyled(']')}`
    } else {
      const dotStyled = isWatched ? palette.teal('●') : palette.slate('○')
      styled = `${palette.border('[')}${dotStyled} ${palette.slate(label)}${palette.border(']')}`
    }
    return {
      boardIndex: idx,
      plain: !palette.enabled && isActive ? `>[${dotPlain} ${label}]<` : plain,
      styled,
      width: visibleWidth(!palette.enabled && isActive ? `>[${dotPlain} ${label}]<` : plain),
    }
  })

  const rightHintPlain = width >= 54 ? '[/] boards' : ''
  const rightHintStyled = rightHintPlain ? palette.slate(rightHintPlain) : ''
  const rightHintReserved = rightHintPlain ? visibleWidth(rightHintPlain) + 2 : 0
  const tabsBudget = Math.max(12, width - rightHintReserved)

  const sep = ' '
  const sepW = 1
  const totalWidth =
    formattedTabs.reduce((sum, t) => sum + t.width, 0) +
    Math.max(0, formattedTabs.length - 1) * sepW

  const hitTabs: RunnerSetupBoardTabHitTarget[] = []
  let leftPart: string

  if (totalWidth <= tabsBudget) {
    let cursorX = 0
    for (const tab of formattedTabs) {
      hitTabs.push({
        boardIndex: tab.boardIndex,
        rect: { x: cursorX, y, width: tab.width, height: 1 },
      })
      cursorX += tab.width + sepW
    }
    leftPart = formattedTabs.map((t) => t.styled).join(sep)
  } else {
    let start = activeIdx
    let end = activeIdx
    const activeTab = formattedTabs[activeIdx]!
    const indW = 2 // "‹ " or " ›"
    let used = activeTab.width

    const canExpand = (candIdx: number): boolean => {
      const cand = formattedTabs[candIdx]
      if (!cand) {
        return false
      }
      const nextStart = Math.min(start, candIdx)
      const nextEnd = Math.max(end, candIdx)
      const leftInd = nextStart > 0 ? indW : 0
      const rightInd = nextEnd < formattedTabs.length - 1 ? indW : 0
      return used + sepW + cand.width + leftInd + rightInd <= tabsBudget
    }

    let progressed = true
    while (progressed) {
      progressed = false
      if (end + 1 < formattedTabs.length && canExpand(end + 1)) {
        end += 1
        used += sepW + formattedTabs[end]!.width
        progressed = true
      }
      if (start - 1 >= 0 && canExpand(start - 1)) {
        start -= 1
        used += sepW + formattedTabs[start]!.width
        progressed = true
      }
    }

    const leftMark = start > 0 ? palette.slate('‹ ') : ''
    const rightMark = end < formattedTabs.length - 1 ? palette.slate(' ›') : ''
    let cursorX = start > 0 ? indW : 0
    for (let i = start; i <= end; i++) {
      const tab = formattedTabs[i]!
      const clampedW = Math.max(1, Math.min(tab.width, tabsBudget - cursorX))
      hitTabs.push({
        boardIndex: tab.boardIndex,
        rect: { x: cursorX, y, width: clampedW, height: 1 },
      })
      cursorX += tab.width + sepW
    }
    leftPart = clampLine(
      `${leftMark}${formattedTabs
        .slice(start, end + 1)
        .map((t) => t.styled)
        .join(sep)}${rightMark}`,
      tabsBudget,
    )
  }

  let fullLine: string
  if (rightHintStyled && visibleWidth(leftPart) + 2 + visibleWidth(rightHintPlain) <= width) {
    const gap = width - visibleWidth(leftPart) - visibleWidth(rightHintPlain)
    fullLine = `${leftPart}${' '.repeat(gap)}${rightHintStyled}`
  } else {
    fullLine = padVisible(leftPart, width)
  }

  return {
    line: isTabRowFocused && palette.enabled ? palette.paintRowSurface(fullLine, width) : fullLine,
    tabs: hitTabs,
  }
}

export function renderHeaderLines(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
  originY: number,
): { lines: string[]; boardTabs: RunnerSetupBoardTabHitTarget[] } {
  const boardSuffix = setup.boardKey ? `${setup.boardName} (${setup.boardKey})` : setup.boardName
  const backHintPlain = width >= 48 ? '[Esc] Back' : '[Esc]'
  const backHintStyled = palette.slate(backHintPlain)
  const backWidth = visibleWidth(backHintPlain)

  const titlePrefix = 'Runner Setup · '
  const titleBudget = Math.max(8, width - backWidth - 2)
  const fullTitle = `${titlePrefix}${boardSuffix}`
  const clippedTitle =
    visibleWidth(fullTitle) <= titleBudget
      ? fullTitle
      : truncateToWidth(fullTitle, titleBudget, '…')
  const titleStyled = palette.boldOrange(clippedTitle)
  const gap = Math.max(1, width - visibleWidth(titleStyled) - backWidth)
  const headerLine = clampLine(`${titleStyled}${' '.repeat(gap)}${backHintStyled}`, width)

  const lines: string[] = [headerLine]
  let boardTabs: RunnerSetupBoardTabHitTarget[] = []

  if (setup.boards.length > 1) {
    const tabY = originY + lines.length
    const strip = renderBoardTabStrip(setup, width, palette, tabY)
    lines.push(strip.line)
    boardTabs = strip.tabs
  }

  const detectedLine = formatDetectedAgentsSummary(setup.agents, width, palette)
  lines.push(detectedLine)
  if (!setup.agentPicker && !setup.modelPicker && !setup.thinkingPicker) {
    lines.push(renderHorizontalRule(width, palette))
  }
  return { lines, boardTabs }
}

export function renderFloatingDialogTopBorder(options: {
  title: string
  hint: string
  innerWidth: number
  width: number
  leftPad: string
  rightPad: string
  palette: TuiPalette
}): string {
  const { title, hint, innerWidth, width, leftPad, rightPad, palette } = options
  const showHint = innerWidth >= visibleWidth(title) + visibleWidth(hint) + 8
  if (showHint) {
    const fill = Math.max(1, innerWidth - visibleWidth(title) - visibleWidth(hint) - 6)
    return clampLine(
      `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(title)}${palette.border(` ${'─'.repeat(fill)} `)}${palette.slate(hint)}${palette.border(' ─┐')}${rightPad}`,
      width,
    )
  }
  const clipped = truncateToWidth(title, Math.max(4, innerWidth - 4), '…')
  const fill = Math.max(0, innerWidth - visibleWidth(clipped) - 3)
  return clampLine(
    `${leftPad}${palette.border('┌─ ')}${palette.boldOrange(clipped)}${palette.border(` ${'─'.repeat(fill)}┐`)}${rightPad}`,
    width,
  )
}

export function renderAgentPickerOverlay(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
  viewportWidth = width,
): { lines: string[]; pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> } {
  const picker = setup.agentPicker
  if (!picker || height <= 0) {
    return { lines: [], pickerRows: [] }
  }

  const roleName = setup.roles[picker.roleIndex]?.role ?? 'role'
  const layout = computeFloatingDialogLayout({
    containerWidth: width,
    viewportWidth,
    containerHeight: height,
    maxWidth: TUI_AGENT_PICKER_DIALOG_MAX_WIDTH,
    contentRowCount: Math.max(1, setup.agentChoices.length),
    originY,
  })
  const { innerWidth, leftMargin, rightMargin, topMargin, bottomMargin, innerPadY, boxHeight } =
    layout
  const listBudget = Math.max(0, layout.visibleContentRows)
  const leftPad = ' '.repeat(leftMargin)
  const rightPad = ' '.repeat(rightMargin)

  let start = picker.scrollOffset
  if (listBudget > 0) {
    if (picker.selectedIndex < start) {
      start = picker.selectedIndex
    } else if (picker.selectedIndex >= start + listBudget) {
      start = picker.selectedIndex - listBudget + 1
    }
    start = Math.max(0, Math.min(Math.max(0, setup.agentChoices.length - listBudget), start))
  }

  const title = `Select Agent · ${roleName}`
  const hint = innerWidth >= 46 ? 'Enter pick · Esc back' : 'Enter/Esc'
  const lines: string[] = []
  const pickerRows: Array<{ choiceIndex: number; rect: RunnerSetupRect }> = []

  for (let i = 0; i < topMargin; i++) {
    lines.push(' '.repeat(width))
  }

  lines.push(
    renderFloatingDialogTopBorder({
      title,
      hint,
      innerWidth,
      width,
      leftPad,
      rightPad,
      palette,
    }),
  )

  const innerBlankRow = `${leftPad}${palette.border('│')}${' '.repeat(innerWidth)}${palette.border('│')}${rightPad}`
  if (innerPadY > 0) {
    lines.push(innerBlankRow)
  }

  for (let i = 0; i < layout.visibleContentRows; i++) {
    const choiceIdx = start + i
    if (choiceIdx >= setup.agentChoices.length) {
      lines.push(innerBlankRow)
      continue
    }

    const agentId = setup.agentChoices[choiceIdx] ?? null
    const selected = choiceIdx === picker.selectedIndex
    const cursor = selected ? palette.boldOrange('▸ ') : '  '

    let rowContent: string
    if (agentId === null) {
      const label = selected ? palette.boldPaper('skip') : palette.slate('skip')
      const badge = palette.slate('opt-out for this role')
      rowContent = ` ${cursor}${label}  ${badge}`
    } else {
      const meta = setup.agents.find((a) => a.id === agentId)
      const badge = formatAgentInlineBadge(agentId, setup.agents, palette, innerWidth < 52)
      const label = selected ? palette.boldPaper(agentId) : palette.paper(agentId)
      const displaySuffix =
        meta && innerWidth >= 56 && meta.displayName.toLowerCase() !== agentId.toLowerCase()
          ? ` ${palette.slate(`(${meta.displayName})`)}`
          : ''
      rowContent = ` ${cursor}${label}${displaySuffix}${badge ? `  ${badge}` : ''}`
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

export function renderBoardEnabledToggleRow(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const focused = setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW
  const pointer = focused ? palette.boldOrange('▸ ') : '  '
  const checkbox = activeBoard.enabled
    ? focused
      ? palette.boldTeal('[x]')
      : palette.teal('[x]')
    : focused
      ? palette.boldAmber('[ ]')
      : palette.slate('[ ]')
  const boardTitle = activeBoard.boardKey
    ? `${activeBoard.boardName} (${activeBoard.boardKey})`
    : activeBoard.boardName
  const labelText = activeBoard.enabled ? `Enabled · ${boardTitle}` : `Disabled · ${boardTitle}`
  const labelStyled = focused
    ? palette.boldPaper(labelText)
    : activeBoard.enabled
      ? palette.boldPaper(labelText)
      : palette.slate(labelText)
  const enabledRoleCount = activeBoard.roles.filter((r) => r.enabled && r.agent !== null).length
  const statusNote = !activeBoard.enabled
    ? palette.slate(width >= 58 ? ' (muted · saved roles preserved)' : ' (muted)')
    : enabledRoleCount === 0
      ? palette.amber(width >= 58 ? ' (toggle a role [x] below)' : ' (no roles on)')
      : palette.teal(
          ` (${String(enabledRoleCount)} ${enabledRoleCount === 1 ? 'role' : 'roles'} on)`,
        )

  const raw = clampLine(`${pointer}${checkbox} ${labelStyled}${statusNote}`, width)
  return focused ? palette.paintRowSurface(raw, width) : padVisible(raw, width)
}

export function renderRunnerSetupStatusLine(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const safeWidth = Math.max(1, Math.floor(width))

  if (setup.confirmMissingBinaries) {
    const missingNames = [
      ...new Set(setup.confirmMissingBinaries.missingAgents.map((m) => m.binary)),
    ]
    const namesText = missingNames.join(', ')
    const full = `⚠ Missing on PATH (${namesText}) — save anyway? [y/Enter] Yes  [n/Esc] No`
    const compact = `⚠ ${namesText} not on PATH. Save? [y] Yes [n] No`
    const chosen = visibleWidth(full) <= safeWidth ? full : compact
    const clipped = clampLine(palette.boldAmber(chosen), safeWidth)
    return palette.paintAmberSurface(clipped, safeWidth)
  }

  if (setup.validationNotice) {
    const notice = `⚠ ${setup.validationNotice}`
    const clipped = clampLine(palette.boldAmber(notice), safeWidth)
    return palette.paintAmberSurface(clipped, safeWidth)
  }

  if (setup.agentPicker) {
    const text = 'Pick an agent with ↑/↓ and press Enter or Space · Esc to cancel'
    return clampLine(palette.slate(text), safeWidth)
  }

  if (setup.modelPicker) {
    const text = 'Type to filter or enter a custom model ID · ↑/↓ move · Enter apply · Esc back'
    return clampLine(palette.slate(text), safeWidth)
  }

  if (setup.thinkingPicker) {
    const text = 'Pick a thinking / effort level with ↑/↓ and press Enter or Space · Esc to cancel'
    return clampLine(palette.slate(text), safeWidth)
  }

  const enabledBoards = setup.boards.filter(isBoardDraftActivelyWatched).length
  const capSummary =
    setup.globalMaxConcurrency !== null ? ` · max ${String(setup.globalMaxConcurrency)} global` : ''
  const multiNote =
    setup.boards.length > 1
      ? `${String(enabledBoards)}/${String(setup.boards.length)} boards on${capSummary} · `
      : ''

  if (!setup.isGitRepo) {
    const nonGitNote =
      safeWidth >= 72
        ? `${multiNote}Non-git workspace (in-place) · writes ${LOCAL_CONFIG_FILENAME}`
        : safeWidth >= 54
          ? `${multiNote}Non-git (in-place) · ${LOCAL_CONFIG_FILENAME}`
          : `${multiNote}Non-git · in-place`
    return clampLine(`${palette.slate('·')} ${palette.slate(nonGitNote)}`, safeWidth)
  }

  const fallbackNote = setup.usedFallbackRoles
    ? safeWidth >= 60
      ? `${multiNote}Default roles · writes ${LOCAL_CONFIG_FILENAME}`
      : `${multiNote}${LOCAL_CONFIG_FILENAME}`
    : safeWidth >= 56
      ? `${multiNote}Writes ${LOCAL_CONFIG_FILENAME} (gitignored)`
      : `${multiNote}${LOCAL_CONFIG_FILENAME}`
  return clampLine(`${palette.slate('·')} ${palette.slate(fallbackNote)}`, safeWidth)
}

export function renderRunnerSetupKeyHints(
  setup: RunnerSetupState,
  width: number,
  palette: TuiPalette,
): string {
  const safeWidth = Math.max(1, Math.floor(width))

  if (setup.confirmMissingBinaries) {
    const hint = `${palette.boldPaper('[y/Enter]')} ${palette.slate('Save anyway')}  ${palette.boldPaper('[n/Esc]')} ${palette.slate('Back')}`
    return clampLine(hint, safeWidth)
  }

  if (setup.agentPicker || setup.thinkingPicker) {
    const hint = `${palette.boldPaper('[↑/↓]')} ${palette.slate('Move')}  ${palette.boldPaper('[Enter/Space]')} ${palette.slate('Select')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Back')}`
    return clampLine(hint, safeWidth)
  }

  if (setup.modelPicker) {
    const hint = `${palette.boldPaper('[Type]')} ${palette.slate('Filter/Custom')}  ${palette.boldPaper('[↑/↓]')} ${palette.slate('Move')}  ${palette.boldPaper('[Enter]')} ${palette.slate('Apply')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Back')}`
    return clampLine(hint, safeWidth)
  }

  const multiBoardHint =
    setup.boards.length > 1 ? `  ${palette.boldPaper('[/]')} ${palette.slate('Board')}` : ''

  if (safeWidth >= (setup.boards.length > 1 ? 100 : 88)) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}${multiBoardHint}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle/Pick')}  ${palette.boldPaper('[←/→]')} ${palette.slate('Edit')}  ${palette.boldPaper('[Tab]')} ${palette.slate('Col')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= (setup.boards.length > 1 ? 76 : 66)) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}${multiBoardHint}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle')}  ${palette.boldPaper('[Esc]')} ${palette.slate('Cancel')}`,
      safeWidth,
    )
  }

  if (safeWidth >= 54) {
    return clampLine(
      `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Space]')} ${palette.slate('Toggle')}  ${palette.boldPaper('[Esc]')}`,
      safeWidth,
    )
  }

  return clampLine(
    `${palette.boldTeal('[Enter]')} ${palette.paper('Save & Start')}  ${palette.boldPaper('[s]')} ${palette.slate('Save')}  ${palette.boldPaper('[Esc]')}`,
    safeWidth,
  )
}
