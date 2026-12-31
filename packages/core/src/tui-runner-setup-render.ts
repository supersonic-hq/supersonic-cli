import { visibleWidth } from '@earendil-works/pi-tui'
import { TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT } from './tui-layout'
import {
  clampLine,
  formatGlobalConcurrencyLabel,
  formatPermissionsLabel,
  makeStepperArrowRects,
  padVisible,
  renderAgentPickerOverlay,
  renderAgentSelectorValue,
  renderBoardEnabledToggleRow,
  renderHeaderLines,
  renderHorizontalRule,
} from './tui-runner-setup-chrome'
import {
  renderInlineSelectorCell,
  renderModelPickerOverlay,
  renderThinkingPickerOverlay,
} from './tui-runner-setup-pickers'
import {
  RUNNER_SETUP_BOARD_ENABLED_ROW,
  RUNNER_SETUP_DESKTOP_MIN_WIDTH,
  getGlobalConcurrencyRow,
  getPermissionsRow,
  type RunnerSetupHitMap,
  type RunnerSetupRect,
  type RunnerSetupRoleRowHitTarget,
  type RunnerSetupState,
} from './tui-runner-setup-state'
import type { TuiPalette } from './tui-theme'

function renderDesktopBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
): {
  lines: string[]
  boardEnabledRect?: RunnerSetupRect
  roleRows: RunnerSetupRoleRowHitTarget[]
  permissionsRect?: RunnerSetupRect
  globalConcurrencyRect?: RunnerSetupRect
  globalConcurrencyDecrementRect?: RunnerSetupRect
  globalConcurrencyIncrementRect?: RunnerSetupRect
} {
  if (height <= 0) {
    return { lines: [], roleRows: [] }
  }

  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const boardMuted = !activeBoard.enabled

  const maxRoleLen = setup.roles.reduce((max, r) => Math.max(max, visibleWidth(r.role)), 9)
  const enabledColW = 4 // "[x] "
  const roleColW = Math.min(16, Math.max(10, maxRoleLen + 1))
  const concColW = 7 // "◀ 1 ▶  "
  const wtColW = !setup.isGitRepo ? 16 : width >= 90 ? 13 : 11
  const thinkingColW = width >= 90 ? 13 : 11
  const remainingW = Math.max(
    28,
    width - 2 - enabledColW - roleColW - concColW - wtColW - thinkingColW - 5,
  )
  const modelColW = Math.min(28, Math.max(13, Math.floor(remainingW * 0.45)))
  const agentColW = Math.max(14, remainingW - modelColW)

  const enabledStartX = 2
  const roleStartX = enabledStartX + enabledColW
  const agentStartX = roleStartX + roleColW + 1
  const modelStartX = agentStartX + agentColW + 1
  const thinkingStartX = modelStartX + modelColW + 1
  const concStartX = thinkingStartX + thinkingColW + 1
  const wtStartX = concStartX + concColW + 1

  const headerRow = clampLine(
    `  ${padVisible(palette.slate('On'), enabledColW)}${padVisible(palette.slate('Role'), roleColW)} ${padVisible(palette.slate('Agent'), agentColW)} ${padVisible(palette.slate('Model'), modelColW)} ${padVisible(palette.slate('Thinking'), thinkingColW)} ${padVisible(palette.slate('Slots'), concColW)} ${padVisible(palette.slate('Worktree'), wtColW)}`,
    width,
  )

  const roleRowStrings: string[] = setup.roles.map((draft, idx) => {
    const isRowFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null
    const isDimmed = boardMuted || !draft.enabled || isSkipped
    const pointer = isRowFocused ? palette.boldOrange('▸ ') : '  '

    const enabledFocused = isRowFocused && setup.focusedCol === 'enabled'
    const enabledBox =
      draft.enabled && !isSkipped
        ? enabledFocused
          ? palette.boldTeal('[x]')
          : boardMuted
            ? palette.slate('[x]')
            : palette.teal('[x]')
        : enabledFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
    const enabledCell = padVisible(enabledBox, enabledColW)

    const roleLabel = isRowFocused
      ? isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
      : isDimmed
        ? palette.slate(draft.role)
        : palette.paper(draft.role)
    const roleCell = padVisible(roleLabel, roleColW)

    const agentFocused = isRowFocused && setup.focusedCol === 'agent'
    const agentCell = padVisible(
      renderAgentSelectorValue({
        agent: draft.agent,
        agents: setup.agents,
        palette,
        maxWidth: agentColW,
        focused: agentFocused,
        dimmed: isDimmed,
        compact: agentColW < 24,
      }),
      agentColW,
    )

    const modelFocused = isRowFocused && setup.focusedCol === 'model' && !isSkipped
    const modelCell = isSkipped
      ? padVisible(palette.slate('  —'), modelColW)
      : padVisible(
          renderInlineSelectorCell({
            value: draft.model,
            defaultLabel: modelColW >= 13 ? '(default)' : '(def)',
            palette,
            maxWidth: modelColW,
            focused: modelFocused,
            dimmed: isDimmed,
          }),
          modelColW,
        )

    const thinkingFocused = isRowFocused && setup.focusedCol === 'thinking' && !isSkipped
    const thinkingCell = isSkipped
      ? padVisible(palette.slate('  —'), thinkingColW)
      : padVisible(
          renderInlineSelectorCell({
            value: draft.thinking,
            defaultLabel: thinkingColW >= 13 ? '(default)' : '(def)',
            palette,
            maxWidth: thinkingColW,
            focused: thinkingFocused,
            dimmed: isDimmed,
          }),
          thinkingColW,
        )

    const concFocused = isRowFocused && setup.focusedCol === 'concurrency' && !isSkipped
    const concCell = isSkipped
      ? padVisible(palette.slate('  —'), concColW)
      : padVisible(
          `${concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')}${concFocused ? palette.boldPaper(String(draft.maxConcurrency)) : isDimmed ? palette.slate(String(draft.maxConcurrency)) : palette.paper(String(draft.maxConcurrency))}${concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')}`,
          concColW,
        )

    const wtFocused =
      setup.isGitRepo && isRowFocused && setup.focusedCol === 'worktree' && !isSkipped
    let wtCell: string
    if (isSkipped) {
      wtCell = padVisible(palette.slate('—'), wtColW)
    } else if (!setup.isGitRepo) {
      wtCell = padVisible(palette.slate(wtColW >= 15 ? '[ ] Off (no git)' : '[ ] Off'), wtColW)
    } else {
      const wtCheck = draft.worktree
        ? wtFocused
          ? palette.boldTeal('[✓]')
          : isDimmed
            ? palette.slate('[✓]')
            : palette.teal('[✓]')
        : wtFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
      const wtLabelText = draft.worktree
        ? wtColW >= 13
          ? 'Isolated'
          : 'On'
        : wtColW >= 13
          ? 'Shared'
          : 'Off'
      const wtLabel = draft.worktree
        ? wtFocused
          ? palette.boldPaper(wtLabelText)
          : isDimmed
            ? palette.slate(wtLabelText)
            : palette.paper(wtLabelText)
        : wtFocused
          ? palette.boldPaper(wtLabelText)
          : palette.slate(wtLabelText)
      wtCell = padVisible(`${wtCheck} ${wtLabel}`, wtColW)
    }

    const rawLine = clampLine(
      `${pointer}${enabledCell}${roleCell} ${agentCell} ${modelCell} ${thinkingCell} ${concCell} ${wtCell}`,
      width,
    )
    return isRowFocused ? palette.paintRowSurface(rawLine, width) : padVisible(rawLine, width)
  })

  const defaultsLabelW = Math.min(28, Math.max(25, enabledColW + roleColW + 2))

  const permFocused = setup.focusedRow === getPermissionsRow(setup)
  const permPointer = permFocused ? palette.boldOrange('▸ ') : '  '
  const permLabel = permFocused ? palette.boldPaper('Permissions') : palette.paper('Permissions')
  const permLeftArrow = permFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const permRightArrow = permFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const permVal = formatPermissionsLabel(setup.permissions)
  const permValStyled = permFocused ? palette.boldTeal(permVal) : palette.teal(permVal)
  const permHint = palette.slate('(full-auto | prompt)')
  const permRaw = clampLine(
    `${padVisible(`${permPointer}${permLabel}`, defaultsLabelW)} ${permLeftArrow}${permValStyled}${permRightArrow}  ${permHint}`,
    width,
  )
  const permRow = permFocused ? palette.paintRowSurface(permRaw, width) : padVisible(permRaw, width)

  const globalFocused = setup.focusedRow === getGlobalConcurrencyRow(setup)
  const globalPointer = globalFocused ? palette.boldOrange('▸ ') : '  '
  const globalLabel = globalFocused
    ? palette.boldPaper('Global max concurrency')
    : palette.paper('Global max concurrency')
  const globalLeftArrow = globalFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const globalRightArrow = globalFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const globalVal = formatGlobalConcurrencyLabel(setup.globalMaxConcurrency)
  const globalValStyled = globalFocused
    ? palette.boldTeal(globalVal)
    : setup.globalMaxConcurrency !== null
      ? palette.teal(globalVal)
      : palette.slate(globalVal)
  const globalHint = palette.slate('(unlimited | 1–16 across boards)')
  const globalRaw = clampLine(
    `${padVisible(`${globalPointer}${globalLabel}`, defaultsLabelW)} ${globalLeftArrow}${globalValStyled}${globalRightArrow}  ${globalHint}`,
    width,
  )
  const globalRow = globalFocused
    ? palette.paintRowSurface(globalRaw, width)
    : padVisible(globalRaw, width)

  const hasEnabledSpacer = height >= TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT
  const fixedChromeLines = 5 + (hasEnabledSpacer ? 1 : 0)
  const roleBudget = Math.max(1, height - fixedChromeLines)
  const focusedRoleIdx = Math.min(
    Math.max(0, setup.roles.length - 1),
    Math.max(0, setup.focusedRow),
  )
  let start = 0
  if (focusedRoleIdx >= roleBudget) {
    start = focusedRoleIdx - roleBudget + 1
  }
  const visibleRoleRows = roleRowStrings.slice(start, start + roleBudget)

  const lines: string[] = []
  const roleRows: RunnerSetupRoleRowHitTarget[] = []

  const boardEnabledY = originY + lines.length
  lines.push(renderBoardEnabledToggleRow(setup, width, palette))
  const boardEnabledRect: RunnerSetupRect = { x: 0, y: boardEnabledY, width, height: 1 }

  if (hasEnabledSpacer && lines.length < height) {
    lines.push(' '.repeat(width))
  }

  if (lines.length < height) {
    lines.push(headerRow)
  }

  for (let i = 0; i < visibleRoleRows.length && lines.length < height; i++) {
    const roleIndex = start + i
    const draft = setup.roles[roleIndex]!
    const rowY = originY + lines.length
    lines.push(visibleRoleRows[i]!)
    const concArrows =
      draft.agent !== null
        ? makeStepperArrowRects(concStartX, visibleWidth(String(draft.maxConcurrency)), rowY, width)
        : {}
    roleRows.push({
      roleIndex,
      rowRect: { x: 0, y: rowY, width, height: 1 },
      enabledRect: { x: 0, y: rowY, width: enabledStartX + enabledColW + roleColW, height: 1 },
      agentRect: { x: agentStartX, y: rowY, width: agentColW, height: 1 },
      ...(draft.agent !== null
        ? {
            modelRect: { x: modelStartX, y: rowY, width: modelColW, height: 1 },
            thinkingRect: { x: thinkingStartX, y: rowY, width: thinkingColW, height: 1 },
          }
        : {}),
      concurrencyRect: { x: concStartX, y: rowY, width: concColW, height: 1 },
      ...(concArrows.decrementRect ? { concurrencyDecrementRect: concArrows.decrementRect } : {}),
      ...(concArrows.incrementRect ? { concurrencyIncrementRect: concArrows.incrementRect } : {}),
      ...(setup.isGitRepo
        ? {
            worktreeRect: { x: wtStartX, y: rowY, width: Math.max(1, width - wtStartX), height: 1 },
          }
        : {}),
    })
  }

  if (lines.length < height - 3) {
    lines.push(' '.repeat(width))
  }
  if (lines.length < height - 2) {
    lines.push(renderHorizontalRule(width, palette, 'Runner defaults'))
  }
  let permissionsRect: RunnerSetupRect | undefined
  if (lines.length < height - 1) {
    const permY = originY + lines.length
    lines.push(permRow)
    permissionsRect = { x: 0, y: permY, width, height: 1 }
  }
  let globalConcurrencyRect: RunnerSetupRect | undefined
  let globalConcurrencyDecrementRect: RunnerSetupRect | undefined
  let globalConcurrencyIncrementRect: RunnerSetupRect | undefined
  if (lines.length < height) {
    const globalY = originY + lines.length
    lines.push(globalRow)
    globalConcurrencyRect = { x: 0, y: globalY, width, height: 1 }
    const globalArrows = makeStepperArrowRects(
      defaultsLabelW + 1,
      visibleWidth(globalVal),
      globalY,
      width,
    )
    globalConcurrencyDecrementRect = globalArrows.decrementRect
    globalConcurrencyIncrementRect = globalArrows.incrementRect
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return {
    lines: lines.slice(0, height),
    boardEnabledRect,
    roleRows,
    ...(permissionsRect ? { permissionsRect } : {}),
    ...(globalConcurrencyRect ? { globalConcurrencyRect } : {}),
    ...(globalConcurrencyDecrementRect ? { globalConcurrencyDecrementRect } : {}),
    ...(globalConcurrencyIncrementRect ? { globalConcurrencyIncrementRect } : {}),
  }
}

function renderNarrowCardBody(
  setup: RunnerSetupState,
  width: number,
  height: number,
  palette: TuiPalette,
  originY: number,
): {
  lines: string[]
  boardEnabledRect?: RunnerSetupRect
  roleRows: RunnerSetupRoleRowHitTarget[]
  permissionsRect?: RunnerSetupRect
  globalConcurrencyRect?: RunnerSetupRect
  globalConcurrencyDecrementRect?: RunnerSetupRect
  globalConcurrencyIncrementRect?: RunnerSetupRect
} {
  if (height <= 0) {
    return { lines: [], roleRows: [] }
  }

  const activeBoard = setup.boards[setup.activeBoardIndex]!
  const boardMuted = !activeBoard.enabled

  interface CardLine {
    text: string
    isFocusedLine: boolean
    kind?:
      | 'board_enabled'
      | 'role_enabled'
      | 'role_agent'
      | 'role_model'
      | 'role_thinking'
      | 'role_model_thinking'
      | 'role_slots'
      | 'permissions'
      | 'global'
    roleIndex?: number
    stepperLeftX?: number
    stepperValueWidth?: number
    thinkingStartX?: number
    worktreeStartX?: number
  }

  const allLines: CardLine[] = []

  const hasSectionSpacer = height >= TUI_RUNNER_SETUP_ENABLED_SPACER_MIN_HEIGHT
  allLines.push({
    text: renderBoardEnabledToggleRow(setup, width, palette),
    isFocusedLine: setup.focusedRow === RUNNER_SETUP_BOARD_ENABLED_ROW,
    kind: 'board_enabled',
  })
  if (hasSectionSpacer && setup.roles.length > 0) {
    allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
  }

  for (let idx = 0; idx < setup.roles.length; idx++) {
    const draft = setup.roles[idx]!
    const isRoleFocused = setup.focusedRow === idx
    const isSkipped = draft.agent === null
    const isDimmed = boardMuted || !draft.enabled || isSkipped

    const enabledFocused = isRoleFocused && setup.focusedCol === 'enabled'
    const rolePrefix = isRoleFocused ? palette.boldOrange('▸ ') : palette.slate('· ')
    const enabledBox =
      draft.enabled && !isSkipped
        ? enabledFocused
          ? palette.boldTeal('[x]')
          : boardMuted
            ? palette.slate('[x]')
            : palette.teal('[x]')
        : enabledFocused
          ? palette.boldAmber('[ ]')
          : palette.slate('[ ]')
    const roleName = isRoleFocused
      ? isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
      : isDimmed
        ? palette.slate(draft.role)
        : palette.boldPaper(draft.role)
    const headerRaw = clampLine(`${rolePrefix}${enabledBox} ${roleName}`, width)
    allLines.push({
      text: enabledFocused
        ? palette.paintRowSurface(headerRaw, width)
        : padVisible(headerRaw, width),
      isFocusedLine: enabledFocused,
      kind: 'role_enabled',
      roleIndex: idx,
    })

    const agentFocused = isRoleFocused && setup.focusedCol === 'agent'
    const agentPrefix = `  ${palette.slate('Agent:')} `
    const agentSelector = renderAgentSelectorValue({
      agent: draft.agent,
      agents: setup.agents,
      palette,
      maxWidth: Math.max(8, width - visibleWidth(agentPrefix)),
      focused: agentFocused,
      dimmed: isDimmed,
      compact: true,
    })
    const agentRaw = clampLine(`${agentPrefix}${agentSelector}`, width)
    allLines.push({
      text: agentFocused ? palette.paintRowSurface(agentRaw, width) : padVisible(agentRaw, width),
      isFocusedLine: agentFocused,
      kind: 'role_agent',
      roleIndex: idx,
    })

    if (!isSkipped) {
      const modelFocused = isRoleFocused && setup.focusedCol === 'model'
      const thinkingFocused = isRoleFocused && setup.focusedCol === 'thinking'
      if (width >= 58) {
        const modelPrefix = `  ${palette.slate('Model:')} `
        const thinkingLabel = `${palette.slate('Thinking:')} `
        const thinkingBudget = Math.max(12, Math.min(18, Math.floor((width - 14) * 0.42)))
        const modelBudget = Math.max(
          12,
          width - visibleWidth(modelPrefix) - 2 - visibleWidth(thinkingLabel) - thinkingBudget,
        )
        const modelPart = renderInlineSelectorCell({
          value: draft.model,
          palette,
          maxWidth: modelBudget,
          focused: modelFocused,
          dimmed: isDimmed,
        })
        const thinkingPart = renderInlineSelectorCell({
          value: draft.thinking,
          palette,
          maxWidth: thinkingBudget,
          focused: thinkingFocused,
          dimmed: isDimmed,
        })
        const leftPart = `${modelPrefix}${modelPart}`
        const thinkingStartX = visibleWidth(leftPart) + 2
        const modelThinkingRaw = clampLine(`${leftPart}  ${thinkingLabel}${thinkingPart}`, width)
        const lineFocused = modelFocused || thinkingFocused
        allLines.push({
          text: lineFocused
            ? palette.paintRowSurface(modelThinkingRaw, width)
            : padVisible(modelThinkingRaw, width),
          isFocusedLine: lineFocused,
          kind: 'role_model_thinking',
          roleIndex: idx,
          thinkingStartX,
        })
      } else {
        const modelPrefix = `  ${palette.slate('Model:')} `
        const modelPart = renderInlineSelectorCell({
          value: draft.model,
          palette,
          maxWidth: Math.max(10, width - visibleWidth(modelPrefix)),
          focused: modelFocused,
          dimmed: isDimmed,
        })
        const modelRaw = clampLine(`${modelPrefix}${modelPart}`, width)
        allLines.push({
          text: modelFocused
            ? palette.paintRowSurface(modelRaw, width)
            : padVisible(modelRaw, width),
          isFocusedLine: modelFocused,
          kind: 'role_model',
          roleIndex: idx,
        })

        const thinkingPrefix = `  ${palette.slate('Thinking:')} `
        const thinkingPart = renderInlineSelectorCell({
          value: draft.thinking,
          palette,
          maxWidth: Math.max(10, width - visibleWidth(thinkingPrefix)),
          focused: thinkingFocused,
          dimmed: isDimmed,
        })
        const thinkingRaw = clampLine(`${thinkingPrefix}${thinkingPart}`, width)
        allLines.push({
          text: thinkingFocused
            ? palette.paintRowSurface(thinkingRaw, width)
            : padVisible(thinkingRaw, width),
          isFocusedLine: thinkingFocused,
          kind: 'role_thinking',
          roleIndex: idx,
        })
      }

      const concFocused = isRoleFocused && setup.focusedCol === 'concurrency'
      const wtFocused = setup.isGitRepo && isRoleFocused && setup.focusedCol === 'worktree'
      const cLeft = concFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
      const cRight = concFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
      const cValText = String(draft.maxConcurrency)
      const cVal = concFocused
        ? palette.boldPaper(cValText)
        : isDimmed
          ? palette.slate(cValText)
          : palette.paper(cValText)

      let wtSection: string
      if (!setup.isGitRepo) {
        wtSection = palette.slate('[ ] Off (no git)')
      } else {
        const wtBox = draft.worktree
          ? wtFocused
            ? palette.boldTeal('[✓]')
            : isDimmed
              ? palette.slate('[✓]')
              : palette.teal('[✓]')
          : wtFocused
            ? palette.boldAmber('[ ]')
            : palette.slate('[ ]')
        const wtVal = draft.worktree
          ? wtFocused
            ? palette.boldPaper('On')
            : isDimmed
              ? palette.slate('On')
              : palette.paper('On')
          : wtFocused
            ? palette.boldPaper('Off')
            : palette.slate('Off')
        wtSection = `${wtBox} ${wtVal}`
      }

      const slotsPrefix = `  ${palette.slate('Slots:')} `
      const stepperLeftX = visibleWidth(slotsPrefix)
      const stepperValueWidth = visibleWidth(cValText)
      const worktreeStartX = stepperLeftX + 2 + stepperValueWidth + 2 + 2
      const slotsWtRaw = clampLine(
        `${slotsPrefix}${cLeft}${cVal}${cRight}  ${palette.slate('Worktree:')} ${wtSection}`,
        width,
      )
      const lineFocused = concFocused || wtFocused
      allLines.push({
        text: lineFocused
          ? palette.paintRowSurface(slotsWtRaw, width)
          : padVisible(slotsWtRaw, width),
        isFocusedLine: lineFocused,
        kind: 'role_slots',
        roleIndex: idx,
        stepperLeftX,
        stepperValueWidth,
        worktreeStartX,
      })
    }

    if (idx < setup.roles.length - 1) {
      allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
    }
  }

  if (hasSectionSpacer && allLines.length > 0) {
    allLines.push({ text: ' '.repeat(width), isFocusedLine: false })
  }
  allLines.push({
    text: renderHorizontalRule(width, palette, 'Runner defaults'),
    isFocusedLine: false,
  })
  const permFocused = setup.focusedRow === getPermissionsRow(setup)
  const permPrefix = permFocused ? palette.boldOrange('▸ ') : '  '
  const pLeft = permFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const pRight = permFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const pVal = formatPermissionsLabel(setup.permissions)
  const pStyled = permFocused ? palette.boldTeal(pVal) : palette.teal(pVal)
  const permRaw = clampLine(
    `${permPrefix}${palette.slate('Permissions:')} ${pLeft}${pStyled}${pRight}`,
    width,
  )
  allLines.push({
    text: permFocused ? palette.paintRowSurface(permRaw, width) : padVisible(permRaw, width),
    isFocusedLine: permFocused,
    kind: 'permissions',
  })

  const globalFocused = setup.focusedRow === getGlobalConcurrencyRow(setup)
  const globalPrefix = globalFocused ? palette.boldOrange('▸ ') : '  '
  const gLeft = globalFocused ? palette.boldOrange('◀ ') : palette.slate('◀ ')
  const gRight = globalFocused ? palette.boldOrange(' ▶') : palette.slate(' ▶')
  const gVal = formatGlobalConcurrencyLabel(setup.globalMaxConcurrency)
  const gStyled = globalFocused
    ? palette.boldTeal(gVal)
    : setup.globalMaxConcurrency !== null
      ? palette.teal(gVal)
      : palette.slate(gVal)
  const gLabel = width >= 46 ? 'Global max:' : 'Global cap:'
  const globalPrefixText = `${globalPrefix}${palette.slate(gLabel)} `
  const globalRaw = clampLine(`${globalPrefixText}${gLeft}${gStyled}${gRight}`, width)
  allLines.push({
    text: globalFocused ? palette.paintRowSurface(globalRaw, width) : padVisible(globalRaw, width),
    isFocusedLine: globalFocused,
    kind: 'global',
    stepperLeftX: visibleWidth(globalPrefixText),
    stepperValueWidth: visibleWidth(gVal),
  })

  const focusedIdx = Math.max(
    0,
    allLines.findIndex((l) => l.isFocusedLine),
  )
  let start = 0
  if (allLines.length > height) {
    const preferredTop = Math.max(0, focusedIdx - 1)
    if (focusedIdx >= height) {
      start = Math.min(allLines.length - height, preferredTop)
    }
  }

  const slice = allLines.slice(start, start + height)
  const visible: string[] = []
  let boardEnabledRect: RunnerSetupRect | undefined
  let permissionsRect: RunnerSetupRect | undefined
  let globalConcurrencyRect: RunnerSetupRect | undefined
  let globalConcurrencyDecrementRect: RunnerSetupRect | undefined
  let globalConcurrencyIncrementRect: RunnerSetupRect | undefined
  const roleRows: RunnerSetupRoleRowHitTarget[] = []

  for (let i = 0; i < slice.length; i++) {
    const item = slice[i]!
    const rowY = originY + i
    visible.push(item.text)
    if (item.kind === 'board_enabled') {
      boardEnabledRect = { x: 0, y: rowY, width, height: 1 }
    } else if (item.kind === 'permissions') {
      permissionsRect = { x: 0, y: rowY, width, height: 1 }
    } else if (item.kind === 'global') {
      globalConcurrencyRect = { x: 0, y: rowY, width, height: 1 }
      if (item.stepperLeftX !== undefined && item.stepperValueWidth !== undefined) {
        const arrows = makeStepperArrowRects(item.stepperLeftX, item.stepperValueWidth, rowY, width)
        globalConcurrencyDecrementRect = arrows.decrementRect
        globalConcurrencyIncrementRect = arrows.incrementRect
      }
    } else if (item.roleIndex !== undefined) {
      if (item.kind === 'role_enabled') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          enabledRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_agent') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          agentRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_model') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          modelRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_thinking') {
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          thinkingRect: { x: 0, y: rowY, width, height: 1 },
        })
      } else if (item.kind === 'role_model_thinking') {
        const splitX = item.thinkingStartX ?? Math.floor(width / 2)
        const modelWidth = Math.max(1, Math.min(width, splitX))
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          modelRect: { x: 0, y: rowY, width: modelWidth, height: 1 },
          ...(splitX < width
            ? {
                thinkingRect: { x: splitX, y: rowY, width: width - splitX, height: 1 },
              }
            : {}),
        })
      } else if (item.kind === 'role_slots') {
        const splitX = item.worktreeStartX ?? Math.floor(width / 2)
        const concWidth = Math.max(1, Math.min(width, splitX))
        const arrows =
          item.stepperLeftX !== undefined && item.stepperValueWidth !== undefined
            ? makeStepperArrowRects(item.stepperLeftX, item.stepperValueWidth, rowY, width)
            : {}
        roleRows.push({
          roleIndex: item.roleIndex,
          rowRect: { x: 0, y: rowY, width, height: 1 },
          concurrencyRect: { x: 0, y: rowY, width: concWidth, height: 1 },
          ...(arrows.decrementRect ? { concurrencyDecrementRect: arrows.decrementRect } : {}),
          ...(arrows.incrementRect ? { concurrencyIncrementRect: arrows.incrementRect } : {}),
          ...(setup.isGitRepo && splitX < width
            ? {
                worktreeRect: { x: splitX, y: rowY, width: width - splitX, height: 1 },
              }
            : {}),
        })
      }
    }
  }

  while (visible.length < height) {
    visible.push(' '.repeat(width))
  }
  return {
    lines: visible.slice(0, height),
    ...(boardEnabledRect ? { boardEnabledRect } : {}),
    roleRows,
    ...(permissionsRect ? { permissionsRect } : {}),
    ...(globalConcurrencyRect ? { globalConcurrencyRect } : {}),
    ...(globalConcurrencyDecrementRect ? { globalConcurrencyDecrementRect } : {}),
    ...(globalConcurrencyIncrementRect ? { globalConcurrencyIncrementRect } : {}),
  }
}

export interface RenderRunnerSetupOptions {
  width: number
  viewportWidth?: number
  height: number
  palette: TuiPalette
  originY?: number
}

export function renderRunnerSetupViewWithLayout(
  setup: RunnerSetupState,
  options: RenderRunnerSetupOptions,
): { lines: string[]; hitMap: RunnerSetupHitMap } {
  const safeWidth = Math.max(30, Math.floor(options.width))
  const layoutWidth = Math.max(30, Math.floor(options.viewportWidth ?? safeWidth))
  const safeHeight = Math.max(1, Math.floor(options.height))
  const originY = options.originY ?? 0
  const { palette } = options

  const header = renderHeaderLines(setup, safeWidth, palette, originY)
  const contentOriginY = originY + header.lines.length
  const contentHeight = Math.max(0, safeHeight - header.lines.length)

  let bodyLines: string[]
  let hitMap: RunnerSetupHitMap

  if (setup.agentPicker) {
    const picker = renderAgentPickerOverlay(
      setup,
      safeWidth,
      contentHeight,
      palette,
      contentOriginY,
      layoutWidth,
    )
    bodyLines = picker.lines
    hitMap = {
      boardTabs: header.boardTabs,
      roleRows: [],
      agentPickerRows: picker.pickerRows,
    }
  } else if (setup.modelPicker) {
    const picker = renderModelPickerOverlay(
      setup,
      safeWidth,
      contentHeight,
      palette,
      contentOriginY,
      layoutWidth,
    )
    bodyLines = picker.lines
    hitMap = {
      boardTabs: header.boardTabs,
      roleRows: [],
      modelPickerRows: picker.pickerRows,
    }
  } else if (setup.thinkingPicker) {
    const picker = renderThinkingPickerOverlay(
      setup,
      safeWidth,
      contentHeight,
      palette,
      contentOriginY,
      layoutWidth,
    )
    bodyLines = picker.lines
    hitMap = {
      boardTabs: header.boardTabs,
      roleRows: [],
      thinkingPickerRows: picker.pickerRows,
    }
  } else if (layoutWidth >= RUNNER_SETUP_DESKTOP_MIN_WIDTH) {
    const desktop = renderDesktopBody(setup, safeWidth, contentHeight, palette, contentOriginY)
    bodyLines = desktop.lines
    hitMap = {
      boardTabs: header.boardTabs,
      ...(desktop.boardEnabledRect ? { boardEnabledRect: desktop.boardEnabledRect } : {}),
      roleRows: desktop.roleRows,
      ...(desktop.permissionsRect ? { permissionsRect: desktop.permissionsRect } : {}),
      ...(desktop.globalConcurrencyRect
        ? { globalConcurrencyRect: desktop.globalConcurrencyRect }
        : {}),
      ...(desktop.globalConcurrencyDecrementRect
        ? { globalConcurrencyDecrementRect: desktop.globalConcurrencyDecrementRect }
        : {}),
      ...(desktop.globalConcurrencyIncrementRect
        ? { globalConcurrencyIncrementRect: desktop.globalConcurrencyIncrementRect }
        : {}),
    }
  } else {
    const narrow = renderNarrowCardBody(setup, safeWidth, contentHeight, palette, contentOriginY)
    bodyLines = narrow.lines
    hitMap = {
      boardTabs: header.boardTabs,
      ...(narrow.boardEnabledRect ? { boardEnabledRect: narrow.boardEnabledRect } : {}),
      roleRows: narrow.roleRows,
      ...(narrow.permissionsRect ? { permissionsRect: narrow.permissionsRect } : {}),
      ...(narrow.globalConcurrencyRect
        ? { globalConcurrencyRect: narrow.globalConcurrencyRect }
        : {}),
      ...(narrow.globalConcurrencyDecrementRect
        ? { globalConcurrencyDecrementRect: narrow.globalConcurrencyDecrementRect }
        : {}),
      ...(narrow.globalConcurrencyIncrementRect
        ? { globalConcurrencyIncrementRect: narrow.globalConcurrencyIncrementRect }
        : {}),
    }
  }

  const combined = [...header.lines, ...bodyLines].map((line) => clampLine(line, safeWidth))
  while (combined.length < safeHeight) {
    combined.push(' '.repeat(safeWidth))
  }
  return {
    lines: combined.slice(0, safeHeight),
    hitMap,
  }
}

export function renderRunnerSetupView(
  setup: RunnerSetupState,
  options: RenderRunnerSetupOptions,
): string[] {
  return renderRunnerSetupViewWithLayout(setup, options).lines
}
