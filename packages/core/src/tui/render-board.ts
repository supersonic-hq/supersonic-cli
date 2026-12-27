import { formatOsc8Hyperlink } from '../terminal'
import { getSharedMarkdownScrollPane } from '../tui-components'
import { hasEmptyStateTopInset, resolvePaneInnerInset } from '../tui-layout'
import type { BoardSnapshot, BoardTaskSummary, TaskHistoryEntry } from '../mcp-client'
import {
  getCockpitTabs,
  getCompletedStages,
  getCompletedTasksTotalCount,
  getHumanGatedTasks,
  getSelectedTask,
  getStageDisplayCount,
  getVisibleTasks,
  isCompletedStage,
  isHumanGatedTask,
  taskDeepLinkUrl,
} from './state'
import {
  padRightVisible,
  renderMutedSectionDivider,
  truncateText,
  truncateTitle,
  visibleLength,
  wrapText,
  type PaneHeaderRightAction,
} from './text'
import type {
  AnsiPalette,
  CockpitRect,
  CockpitRowHitTarget,
  CockpitStageTabHitTarget,
  CockpitState,
  PaginationCursorState,
  TaskHistoryState,
} from './types'
import { formatTaskLeaseStatus } from './workers-state'

export function buildDoneToggleHeaderAction(
  includeDoneInAll: boolean,
  palette: AnsiPalette,
): PaneHeaderRightAction {
  const fullLabel = includeDoneInAll ? 'hide done' : 'show done'
  const compactLabel = includeDoneInAll ? 'hide' : 'done'
  if (!palette.enabled) {
    return {
      plain: `d ${fullLabel}`,
      styled: `d ${fullLabel}`,
      compactPlain: `d ${compactLabel}`,
      compactStyled: `d ${compactLabel}`,
    }
  }
  const keyStyled = includeDoneInAll ? palette.boldOrange('d') : palette.boldPaper('d')
  const textStyled = includeDoneInAll ? palette.paper(fullLabel) : palette.slate(fullLabel)
  const compactTextStyled = includeDoneInAll
    ? palette.paper(compactLabel)
    : palette.slate(compactLabel)
  return {
    plain: `d ${fullLabel}`,
    styled: `${keyStyled} ${textStyled}`,
    compactPlain: `d ${compactLabel}`,
    compactStyled: `${keyStyled} ${compactTextStyled}`,
  }
}

export function renderTabStripWithLayout(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  y = 0,
): { line: string; tabs: CockpitStageTabHitTarget[] } {
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const activeIdx = Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))

  const formattedTabs = tabs.map((tab, idx) => {
    const isActive = idx === activeIdx
    const hasPausedBadge = tab.kind === 'workers' && state.pausedRoles.length > 0
    const countText = tab.count === null ? '·' : String(tab.count)
    if (!palette.enabled) {
      const pauseSuffix = hasPausedBadge ? `!${String(state.pausedRoles.length)}` : ''
      const plain = isActive
        ? `[${tab.label} (${countText}${pauseSuffix})]`
        : `${tab.label} (${countText}${pauseSuffix})`
      return { plain, styled: plain, width: visibleLength(plain), isActive }
    }
    if (isActive) {
      const pauseSuffix = hasPausedBadge ? ` ▲${String(state.pausedRoles.length)}` : ''
      const plain = `▸ ${tab.label} ${countText}${pauseSuffix}`
      const styled = `${palette.boldOrange('▸')} ${palette.underline(palette.boldPaper(tab.label))} ${palette.boldOrange(countText)}${hasPausedBadge ? ` ${palette.boldAmber(`▲${String(state.pausedRoles.length)}`)}` : ''}`
      return { plain, styled, width: visibleLength(plain), isActive }
    }
    const pauseSuffix = hasPausedBadge ? ` ▲${String(state.pausedRoles.length)}` : ''
    const plain = `${tab.label} ${countText}${pauseSuffix}`
    const countStyled =
      tab.kind === 'workers' && tab.count !== null && tab.count > 0
        ? palette.teal(countText)
        : palette.slate(countText)
    const styled = `${palette.slate(tab.label)} ${countStyled}${hasPausedBadge ? ` ${palette.amber(`▲${String(state.pausedRoles.length)}`)}` : ''}`
    return { plain, styled, width: visibleLength(plain), isActive }
  })

  const sep = '  '
  const sepWidth = sep.length

  // Try fitting all tabs first
  const totalWidth =
    formattedTabs.reduce((sum, t) => sum + t.width, 0) +
    Math.max(0, formattedTabs.length - 1) * sepWidth
  if (totalWidth <= width) {
    const hitTabs: CockpitStageTabHitTarget[] = []
    let cursorX = 0
    for (let i = 0; i < formattedTabs.length; i++) {
      const t = formattedTabs[i]!
      hitTabs.push({
        columnIndex: i,
        rect: { x: cursorX, y, width: t.width, height: 1 },
      })
      cursorX += t.width + sepWidth
    }
    return { line: formattedTabs.map((t) => t.styled).join(sep), tabs: hitTabs }
  }

  // Window tabs around activeIdx so the active tab is always visible
  let start = activeIdx
  let end = activeIdx
  const activeTab = formattedTabs[activeIdx]!
  const indicatorWidth = 2 // "‹ " or " ›"
  const initialLeftInd = start > 0 ? indicatorWidth : 0
  const initialRightInd = end < formattedTabs.length - 1 ? indicatorWidth : 0
  const initialInd = initialLeftInd + initialRightInd

  if (activeTab.width + initialInd > width) {
    const leftMark = start > 0 && width > initialInd ? palette.slate('‹ ') : ''
    const rightMark =
      end < formattedTabs.length - 1 && width > initialInd ? palette.slate(' ›') : ''
    const usedInd = (leftMark ? indicatorWidth : 0) + (rightMark ? indicatorWidth : 0)
    const tabBudget = Math.max(1, width - usedInd)
    const clippedPlain = truncateText(activeTab.plain, tabBudget)
    const clippedActive = palette.enabled ? palette.boldOrange(clippedPlain) : clippedPlain
    const startX = leftMark ? indicatorWidth : 0
    return {
      line: `${leftMark}${clippedActive}${rightMark}`,
      tabs: [
        {
          columnIndex: activeIdx,
          rect: { x: startX, y, width: visibleLength(clippedPlain), height: 1 },
        },
      ],
    }
  }

  let used = activeTab.width

  const canExpand = (candidateIdx: number): boolean => {
    const cand = formattedTabs[candidateIdx]
    if (!cand) {
      return false
    }
    const nextStart = Math.min(start, candidateIdx)
    const nextEnd = Math.max(end, candidateIdx)
    const leftInd = nextStart > 0 ? indicatorWidth : 0
    const rightInd = nextEnd < formattedTabs.length - 1 ? indicatorWidth : 0
    return used + sepWidth + cand.width + leftInd + rightInd <= width
  }

  let progressed = true
  while (progressed) {
    progressed = false
    if (end + 1 < formattedTabs.length && canExpand(end + 1)) {
      end += 1
      used += sepWidth + formattedTabs[end]!.width
      progressed = true
    }
    if (start - 1 >= 0 && canExpand(start - 1)) {
      start -= 1
      used += sepWidth + formattedTabs[start]!.width
      progressed = true
    }
  }

  const leftMark = start > 0 ? palette.slate('‹ ') : ''
  const rightMark = end < formattedTabs.length - 1 ? palette.slate(' ›') : ''
  const hitTabs: CockpitStageTabHitTarget[] = []
  let cursorX = start > 0 ? indicatorWidth : 0
  for (let i = start; i <= end; i++) {
    const t = formattedTabs[i]!
    hitTabs.push({
      columnIndex: i,
      rect: { x: cursorX, y, width: t.width, height: 1 },
    })
    cursorX += t.width + sepWidth
  }
  const slice = formattedTabs
    .slice(start, end + 1)
    .map((t) => t.styled)
    .join(sep)
  return { line: `${leftMark}${slice}${rightMark}`, tabs: hitTabs }
}

export function renderTabStrip(state: CockpitState, width: number, palette: AnsiPalette): string {
  return renderTabStripWithLayout(state, width, palette).line
}

export function renderHumanGateBanner(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
): string | null {
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length === 0) {
    return null
  }
  const first = humanGated[0]!
  const assignee = first.task.assignee_handle ? `@${first.task.assignee_handle}` : 'Any human'
  const more = humanGated.length > 1 ? ` (+${String(humanGated.length - 1)})` : ''
  const compact = width < 68

  const actionPlain = compact ? '[O]' : '[O] open gate'
  const actionStyled = compact
    ? `${palette.amber('[')}${palette.boldPaper('O')}${palette.amber(']')}`
    : `${palette.amber('[')}${palette.boldPaper('O')}${palette.amber('] open gate')}`
  const actionWidth = visibleLength(actionPlain)

  const leadPlain = palette.enabled
    ? compact
      ? ` ▲ ${first.task.key} ${assignee} `
      : ` ▲ HUMAN GATE · ${first.task.key} ${assignee} · `
    : compact
      ? `! ${first.task.key} [${assignee}] `
      : `! Human gate: ${first.task.key} [${assignee}] `

  const leadStyled = palette.enabled
    ? compact
      ? ` ${palette.boldAmber('▲')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} `
      : ` ${palette.boldAmber('▲ HUMAN GATE')} ${palette.amber('·')} ${palette.boldPaper(first.task.key)} ${palette.amber(assignee)} ${palette.amber('·')} `
    : leadPlain

  const leadWidth = visibleLength(leadPlain)
  const rightPad = palette.enabled ? 1 : 0
  const titleBudget = Math.max(0, width - leadWidth - actionWidth - rightPad - 2)

  if (titleBudget <= 4) {
    const fallback = `${leadPlain}${first.task.title}${more}`
    return palette.paintAmberSurface(palette.amber(truncateText(fallback, width)), width)
  }

  const titleClipped = truncateTitle(`${first.task.title}${more}`, titleBudget)
  const leftContent = `${leadStyled}${palette.amber(titleClipped)}`
  const leftWidth = visibleLength(leftContent)
  const gap = Math.max(1, width - leftWidth - actionWidth - rightPad)
  const fullLine = `${leftContent}${' '.repeat(gap)}${actionStyled}${' '.repeat(rightPad)}`
  return palette.paintAmberSurface(fullLine, width)
}

export function renderTaskRow(params: {
  task: BoardTaskSummary
  snapshot: BoardSnapshot
  selected: boolean
  showStageBadge: boolean
  keyColWidth: number
  width: number
  palette: AnsiPalette
}): string {
  const { task, snapshot, selected, showStageBadge, keyColWidth, width, palette } = params
  const humanGated = isHumanGatedTask(task, snapshot)
  const stageKind = snapshot.board.statuses[task.status]?.kind ?? ''
  const compact = width < 56

  const markerPlain = selected ? (palette.enabled ? '▸ ' : '> ') : '  '
  const markerStyled = selected && palette.enabled ? palette.boldOrange('▸ ') : markerPlain
  const keyPadded = padRightVisible(task.key, keyColWidth)

  const keyStyled = !palette.enabled
    ? keyPadded
    : selected
      ? palette.boldOrange(keyPadded)
      : humanGated
        ? palette.amber(keyPadded)
        : task.leased
          ? palette.tealHi(keyPadded)
          : palette.slate(keyPadded)

  // Optional left stage tag only in "All" view (kept compact & fixed-width for tabular alignment)
  let stagePartStyled = ''
  let stagePartWidth = 0
  if (showStageBadge && width >= 54) {
    const stageMax = compact ? 9 : 12
    const stageText = padRightVisible(truncateText(task.status, stageMax), stageMax)
    const stageColored = !palette.enabled
      ? `[${truncateText(task.status, stageMax)}]`
      : stageKind === 'working'
        ? palette.teal(stageText)
        : stageKind === 'claimable'
          ? palette.paper(stageText)
          : stageKind === 'human'
            ? palette.amber(stageText)
            : palette.slate(stageText)
    stagePartStyled = ` ${stageColored}`
    stagePartWidth = visibleLength(stagePartStyled)
  }

  // Right-aligned quiet metadata pills (status + owner/role)
  const rightMeta: Array<{ plain: string; styled: string }> = []
  if (humanGated) {
    const label = palette.enabled ? (compact ? '▲' : '▲ human') : compact ? '[!]' : '[HUMAN]'
    rightMeta.push({ plain: label, styled: palette.boldAmber(label) })
  } else if (task.leased) {
    const label = palette.enabled ? (compact ? '●' : '● leased') : compact ? '[L]' : '[leased]'
    rightMeta.push({ plain: label, styled: palette.teal(label) })
  }
  if (task.blockers.length > 0) {
    const label = palette.enabled ? (compact ? '⊘' : '⊘ blocked') : compact ? '[B]' : '[blocked]'
    rightMeta.push({ plain: label, styled: palette.amber(label) })
  }

  if (task.assignee_handle) {
    const label = `@${truncateText(task.assignee_handle, compact ? 9 : 14)}`
    rightMeta.push({ plain: label, styled: palette.amber(label) })
  } else if (task.role) {
    const label = palette.enabled
      ? truncateText(task.role, compact ? 8 : 11)
      : `[${truncateText(task.role, compact ? 8 : 11)}]`
    rightMeta.push({ plain: label, styled: palette.slate(label) })
  }

  const leftPrefix = `${markerStyled}${keyStyled}${stagePartStyled}  `
  const leftPrefixWidth = visibleLength(markerPlain) + keyColWidth + stagePartWidth + 2
  const rightPad = palette.enabled ? 1 : 0

  // Keep as many right-aligned metadata pills as fit while preserving at least 16 chars for title
  const keptRight: Array<{ plain: string; styled: string }> = []
  let rightWidth = 0
  for (const pill of rightMeta) {
    const sepW = keptRight.length > 0 ? 2 : 0
    const nextW = rightWidth + sepW + visibleLength(pill.plain)
    if (leftPrefixWidth + 16 + 2 + nextW + rightPad <= width) {
      keptRight.push(pill)
      rightWidth = nextW
    }
  }

  const reservedRight = keptRight.length > 0 ? rightWidth + 2 + rightPad : rightPad
  const titleBudget = Math.max(0, width - leftPrefixWidth - reservedRight)
  const titlePlain = titleBudget > 0 ? truncateTitle(task.title, titleBudget) : ''
  const titleStyled =
    titlePlain.length === 0
      ? ''
      : !palette.enabled
        ? titlePlain
        : selected
          ? palette.boldPaper(titlePlain)
          : palette.paper(titlePlain)

  let line: string
  if (keptRight.length > 0) {
    const leftCombined = `${leftPrefix}${titleStyled}`
    const leftW = visibleLength(leftCombined)
    const rightCombined = keptRight.map((p) => p.styled).join('  ')
    const gap = Math.max(1, width - leftW - rightWidth - rightPad)
    line = `${leftCombined}${' '.repeat(gap)}${rightCombined}${' '.repeat(rightPad)}`
  } else {
    line = `${leftPrefix}${titleStyled}`
  }

  if (selected && palette.enabled) {
    return palette.paintRowSurface(line, width)
  }
  return padRightVisible(line, width)
}

export function renderTaskListLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  originY?: number
}): {
  lines: string[]
  scrollLabel: string
  rows: CockpitRowHitTarget[]
  emptyDoneToggleRect?: CockpitRect
} {
  const { state, width, height, palette } = params
  const originY = params.originY ?? 0
  const tasks = getVisibleTasks(state)
  const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
    includeDoneInAll: state.includeDoneInAll,
    ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
  })
  const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
  const isAllTab = activeTab?.kind === 'all'
  const showStageBadge = isAllTab

  const activeStage = activeTab?.kind === 'stage' ? activeTab.stage : null
  const pageState = activeStage ? state.stagePagination?.[activeStage] : undefined

  if (height <= 0) {
    return { lines: [], scrollLabel: '', rows: [] }
  }

  // Build display rows when on All tab with includeDoneInAll enabled so we can interleave
  // subtle muted `Done · N` section dividers (supporting multiple completed stages in stage_order).
  type TaskListDisplayRow =
    | { kind: 'task'; task: BoardTaskSummary; taskIndex: number }
    | { kind: 'spacer' }
    | { kind: 'divider'; stage: string; count: number | null }
    | { kind: 'status'; text: string; tone: 'slate' | 'coral' }

  const completedStages = isAllTab ? getCompletedStages(state.snapshot) : []
  let displayRows: TaskListDisplayRow[] | null = null
  if (isAllTab && state.includeDoneInAll) {
    displayRows = []
    let taskIndex = 0
    for (const task of tasks) {
      if (!isCompletedStage(state.snapshot, task.status)) {
        displayRows.push({ kind: 'task', task, taskIndex })
        taskIndex += 1
      }
    }
    const seenCompletedStages = new Set<string>()
    for (const stage of completedStages) {
      seenCompletedStages.add(stage)
      const stageTasks: Array<{ task: BoardTaskSummary; taskIndex: number }> = []
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i]!
        if (t.status === stage) {
          stageTasks.push({ task: t, taskIndex: i })
        }
      }
      const stagePage = state.stagePagination?.[stage]
      if (stageTasks.length > 0 || stagePage?.loading || stagePage?.error) {
        if (displayRows.length > 0 && height >= 4) {
          displayRows.push({ kind: 'spacer' })
        }
        displayRows.push({
          kind: 'divider',
          stage,
          count: getStageDisplayCount(state.snapshot, stage, state.stagePagination),
        })
        if (stageTasks.length > 0) {
          for (const entry of stageTasks) {
            displayRows.push({ kind: 'task', task: entry.task, taskIndex: entry.taskIndex })
          }
        } else if (stagePage?.loading) {
          displayRows.push({ kind: 'status', text: `Loading ${stage} tasks…`, tone: 'slate' })
        } else if (stagePage?.error) {
          displayRows.push({ kind: 'status', text: stagePage.error, tone: 'coral' })
        }
      }
    }
    // Include any completed tasks whose stage was not listed in stage_order
    const extraCompleted = tasks
      .map((task, idx) => ({ task, taskIndex: idx }))
      .filter(
        ({ task }) =>
          isCompletedStage(state.snapshot, task.status) && !seenCompletedStages.has(task.status),
      )
    if (extraCompleted.length > 0) {
      if (displayRows.length > 0 && height >= 4) {
        displayRows.push({ kind: 'spacer' })
      }
      const extraStage = extraCompleted[0]!.task.status
      displayRows.push({
        kind: 'divider',
        stage: extraStage,
        count: extraCompleted.length,
      })
      for (const entry of extraCompleted) {
        displayRows.push({ kind: 'task', task: entry.task, taskIndex: entry.taskIndex })
      }
    }
  }

  if (tasks.length === 0) {
    // If All + includeDoneInAll has loading/error divider rows, render them cleanly
    if (displayRows && displayRows.length > 0) {
      const lines: string[] = []
      for (let i = 0; i < Math.min(height, displayRows.length); i++) {
        const row = displayRows[i]!
        if (row.kind === 'spacer') {
          lines.push(' '.repeat(width))
        } else if (row.kind === 'divider') {
          lines.push(renderMutedSectionDivider(row.stage, row.count, width, palette))
        } else if (row.kind === 'status') {
          const clipped = truncateText(row.text, Math.max(1, width - 2))
          const styled = row.tone === 'coral' ? palette.coral(clipped) : palette.slate(clipped)
          lines.push(padRightVisible(`  ${styled}`, width))
        }
      }
      while (lines.length < height) {
        lines.push(' '.repeat(width))
      }
      const hasError = displayRows.some((r) => r.kind === 'status' && r.tone === 'coral')
      return { lines, scrollLabel: hasError ? 'err' : '', rows: [] }
    }

    // Calm empty active state on All tab when completed tasks are available
    if (isAllTab && !state.includeDoneInAll) {
      const completedTotal = getCompletedTasksTotalCount(state.snapshot, state.stagePagination)
      const hasAvailableCompleted =
        (completedTotal !== null && completedTotal > 0) ||
        (completedTotal === null && completedStages.length > 0)
      if (hasAvailableCompleted) {
        const lines: string[] = []
        if (hasEmptyStateTopInset(height)) {
          lines.push(' '.repeat(width))
        }
        const heading = truncateText('No active tasks.', Math.max(1, width - 2))
        lines.push(padRightVisible(`  ${palette.slate(heading)}`, width))

        let emptyDoneToggleRect: CockpitRect | undefined
        if (lines.length < height) {
          const promptPlain =
            completedTotal !== null
              ? `[d] Show ${String(completedTotal)} done ${completedTotal === 1 ? 'task' : 'tasks'}`
              : '[d] Show done tasks'
          const fittedPlain = truncateText(promptPlain, Math.max(1, width - 2))
          const promptStyled =
            palette.enabled && fittedPlain.startsWith('[d] ')
              ? `${palette.orange('[')}${palette.boldPaper('d')}${palette.orange(']')} ${palette.paper(fittedPlain.slice(4))}`
              : fittedPlain
          const toggleY = originY + lines.length
          lines.push(padRightVisible(`  ${promptStyled}`, width))
          emptyDoneToggleRect = {
            x: 2,
            y: toggleY,
            width: visibleLength(fittedPlain),
            height: 1,
          }
        }
        while (lines.length < height) {
          lines.push(' '.repeat(width))
        }
        return {
          lines,
          scrollLabel: '0/0',
          rows: [],
          ...(emptyDoneToggleRect ? { emptyDoneToggleRect } : {}),
        }
      }
    }

    const stageLabel = activeTab?.label ?? 'stage'
    if (pageState?.loading) {
      const lines: string[] = []
      if (hasEmptyStateTopInset(height)) {
        lines.push(' '.repeat(width))
      }
      if (lines.length < height) {
        lines.push(padRightVisible(`  ${palette.slate(`Loading ${stageLabel} tasks…`)}`, width))
      }
      while (lines.length < height) {
        lines.push(' '.repeat(width))
      }
      return { lines, scrollLabel: '', rows: [] }
    }
    if (pageState?.error) {
      const errLines: string[] = []
      if (hasEmptyStateTopInset(height)) {
        errLines.push(' '.repeat(width))
      }
      if (errLines.length < height) {
        errLines.push(
          padRightVisible(
            `  ${palette.coral(truncateText(pageState.error, Math.max(1, width - 2)))}`,
            width,
          ),
        )
      }
      if (errLines.length < height) {
        errLines.push(padRightVisible(`  ${palette.slate('Press r to retry.')}`, width))
      }
      while (errLines.length < height) {
        errLines.push(' '.repeat(width))
      }
      return { lines: errLines, scrollLabel: 'err', rows: [] }
    }
    const emptyMsg = `No tasks in ${stageLabel}. Use ←/→ or Tab to switch stages, or "a" for All.`
    const topInset = hasEmptyStateTopInset(height)
    const wrapped = wrapText(
      emptyMsg,
      Math.max(1, width - 2),
      Math.max(1, height - (topInset ? 1 : 0)),
    )
    const lines: string[] = []
    if (topInset) {
      lines.push(' '.repeat(width))
    }
    for (const line of wrapped) {
      if (lines.length < height) {
        lines.push(padRightVisible(`  ${palette.slate(line)}`, width))
      }
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '0/0', rows: [] }
  }

  const allCompletedPageStates =
    isAllTab && state.includeDoneInAll
      ? completedStages
          .map((stage) => state.stagePagination?.[stage])
          .filter((p): p is PaginationCursorState => Boolean(p))
      : []
  const loadingMore =
    Boolean(pageState?.loadingMore) || allCompletedPageStates.some((p) => p.loadingMore)
  const loadMoreError = Boolean(
    pageState?.error || allCompletedPageStates.some((p) => Boolean(p.error)),
  )
  const hasNextCursor = Boolean(
    pageState?.nextCursor || allCompletedPageStates.some((p) => Boolean(p.nextCursor)),
  )

  const hasFooterIndicator = height >= 3 && (loadingMore || loadMoreError)
  const listHeight = hasFooterIndicator ? height - 1 : height

  const selectedIdx = Math.max(0, Math.min(tasks.length - 1, state.selectedTaskIndex))

  if (displayRows) {
    const selectedDisplayIdx = Math.max(
      0,
      displayRows.findIndex((row) => row.kind === 'task' && row.taskIndex === selectedIdx),
    )
    let scrollOffset = Math.max(0, Math.min(state.scrollOffset, displayRows.length - 1))
    if (selectedDisplayIdx < scrollOffset) {
      scrollOffset = selectedDisplayIdx
    } else if (selectedDisplayIdx >= scrollOffset + listHeight) {
      scrollOffset = selectedDisplayIdx - listHeight + 1
    }
    // Keep the section divider directly above the first completed task visible when landing on it
    if (
      selectedDisplayIdx > 0 &&
      selectedDisplayIdx === scrollOffset &&
      displayRows[selectedDisplayIdx - 1]?.kind === 'divider' &&
      listHeight >= 2
    ) {
      scrollOffset = selectedDisplayIdx - 1
    }
    const maxOffset = Math.max(0, displayRows.length - listHeight)
    scrollOffset = Math.min(scrollOffset, maxOffset)

    const visibleSlice = displayRows.slice(scrollOffset, scrollOffset + listHeight)
    const keyColWidth = visibleSlice.reduce(
      (max, row) => (row.kind === 'task' ? Math.max(max, visibleLength(row.task.key)) : max),
      6,
    )

    const rows: CockpitRowHitTarget[] = []
    const lines = visibleSlice.map((row, offset) => {
      if (row.kind === 'spacer') {
        return ' '.repeat(width)
      }
      if (row.kind === 'divider') {
        return renderMutedSectionDivider(row.stage, row.count, width, palette)
      }
      if (row.kind === 'status') {
        const clipped = truncateText(row.text, Math.max(1, width - 2))
        const styled = row.tone === 'coral' ? palette.coral(clipped) : palette.slate(clipped)
        return padRightVisible(`  ${styled}`, width)
      }
      rows.push({ y: originY + offset, index: row.taskIndex })
      return renderTaskRow({
        task: row.task,
        snapshot: state.snapshot,
        selected: row.taskIndex === selectedIdx,
        showStageBadge,
        keyColWidth,
        width,
        palette,
      })
    })

    while (lines.length < listHeight) {
      lines.push(' '.repeat(width))
    }
    if (hasFooterIndicator) {
      const footerText = loadingMore
        ? palette.slate('Loading more…')
        : palette.amber(
            truncateText('! Failed to load more — press r or ↓ to retry', Math.max(1, width - 2)),
          )
      lines.push(padRightVisible(`  ${footerText}`, width))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }

    const hasAbove = scrollOffset > 0
    const hasBelow = scrollOffset + listHeight < displayRows.length
    const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
    const moreSuffix = hasNextCursor ? '+' : ''
    const scrollLabel = `${String(selectedIdx + 1)}/${String(tasks.length)}${moreSuffix}${arrows ? ` ${arrows}` : ''}`
    return { lines, scrollLabel, rows }
  }

  let scrollOffset = Math.max(0, Math.min(state.scrollOffset, tasks.length - 1))
  if (selectedIdx < scrollOffset) {
    scrollOffset = selectedIdx
  } else if (selectedIdx >= scrollOffset + listHeight) {
    scrollOffset = selectedIdx - listHeight + 1
  }
  const maxOffset = Math.max(0, tasks.length - listHeight)
  scrollOffset = Math.min(scrollOffset, maxOffset)

  const visibleSlice = tasks.slice(scrollOffset, scrollOffset + listHeight)
  const keyColWidth = visibleSlice.reduce((max, task) => Math.max(max, visibleLength(task.key)), 6)

  const rows: CockpitRowHitTarget[] = []
  const lines = visibleSlice.map((task, offset) => {
    rows.push({ y: originY + offset, index: scrollOffset + offset })
    return renderTaskRow({
      task,
      snapshot: state.snapshot,
      selected: scrollOffset + offset === selectedIdx,
      showStageBadge,
      keyColWidth,
      width,
      palette,
    })
  })

  while (lines.length < listHeight) {
    lines.push(' '.repeat(width))
  }

  if (hasFooterIndicator) {
    const footerText = loadingMore
      ? palette.slate('Loading more…')
      : palette.amber(
          truncateText('! Failed to load more — press r or ↓ to retry', Math.max(1, width - 2)),
        )
    lines.push(padRightVisible(`  ${footerText}`, width))
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }

  const hasAbove = scrollOffset > 0
  const hasBelow = scrollOffset + listHeight < tasks.length
  const arrows = `${hasAbove ? '▲' : ''}${hasBelow ? '▼' : ''}`
  const moreSuffix = hasNextCursor ? '+' : ''
  const scrollLabel = `${String(selectedIdx + 1)}/${String(tasks.length)}${moreSuffix}${arrows ? ` ${arrows}` : ''}`
  return { lines, scrollLabel, rows }
}

export function formatTaskHistoryEntry(entry: TaskHistoryEntry): string {
  const parts: string[] = [`**${entry.action}**`]
  if (entry.status) {
    parts.push(`→ ${entry.status}`)
  }
  if (entry.assignee_handle) {
    parts.push(`(@${entry.assignee_handle})`)
  } else if (entry.role) {
    parts.push(`(${entry.role})`)
  }
  if (entry.inserted_at) {
    parts.push(`· ${entry.inserted_at.replace('T', ' ').slice(0, 16)}`)
  }
  const checkpoint = entry.checkpoint?.trim()
  if (checkpoint) {
    const firstLine = checkpoint.split(/\r?\n/)[0]?.trim() ?? ''
    if (firstLine) {
      parts.push(`— ${firstLine.slice(0, 100)}`)
    }
  }
  return `- ${parts.join(' ')}`
}

export function buildTaskDetailMarkdown(
  task: BoardTaskSummary,
  historyState?: TaskHistoryState,
): string {
  const sections: string[] = []
  const checkpointText = task.checkpoint?.trim()
  sections.push(`## Checkpoint\n\n${checkpointText || '_None recorded yet._'}`)
  const descText = task.description?.trim()
  if (descText) {
    sections.push(`## Description\n\n${descText}`)
  }
  if (historyState) {
    if (historyState.loading && historyState.items.length === 0) {
      sections.push('## History\n\n_Loading history…_')
    } else if (historyState.error && historyState.items.length === 0) {
      sections.push(
        `## History\n\n_Failed to load history: ${historyState.error} (press r to retry)_`,
      )
    } else if (historyState.items.length > 0) {
      const historyLines = historyState.items.map(formatTaskHistoryEntry)
      if (historyState.loadingMore) {
        historyLines.push('\n_Loading more…_')
      } else if (historyState.error) {
        historyLines.push('\n_Failed to load more history — press r or scroll down to retry._')
      } else if (historyState.nextCursor) {
        historyLines.push('\n_Scroll down for more history…_')
      }
      sections.push(`## History\n\n${historyLines.join('\n')}`)
    } else if (historyState.loaded) {
      sections.push('## History\n\n_No history recorded yet._')
    }
  }
  return sections.join('\n\n')
}

export function renderDetailLines(params: {
  state: CockpitState
  width: number
  height: number
  palette: AnsiPalette
  hyperlink: boolean
  nowMs?: number
}): { lines: string[]; scrollLabel: string; maxScrollOffset: number } {
  const { state, width, height, palette, hyperlink, nowMs } = params
  const lines: string[] = []
  if (height <= 0) {
    return { lines, scrollLabel: '', maxScrollOffset: 0 }
  }

  const innerPad = resolvePaneInnerInset(width)
  const contentWidth = Math.max(1, width - innerPad * 2)
  const padStr = ' '.repeat(innerPad)
  const pushInset = (styled: string): void => {
    lines.push(padRightVisible(`${padStr}${styled}`, width))
  }

  const task = getSelectedTask(state)
  if (!task) {
    if (hasEmptyStateTopInset(height)) {
      lines.push(' '.repeat(width))
    }
    if (lines.length < height) {
      pushInset(palette.slate(truncateText('Select a task to inspect details.', contentWidth)))
    }
    while (lines.length < height) {
      lines.push(' '.repeat(width))
    }
    return { lines, scrollLabel: '', maxScrollOffset: 0 }
  }

  // 1. Pinned Title (up to 2 wrapped lines; key highlighted in Signal Orange on line 1)
  const titleLines = wrapText(`${task.key} — ${task.title}`, contentWidth, Math.min(2, height))
  for (let idx = 0; idx < titleLines.length; idx++) {
    const tLine = titleLines[idx]!
    if (idx === 0 && palette.enabled && tLine.startsWith(`${task.key} — `)) {
      const rest = tLine.slice(task.key.length + 3)
      pushInset(`${palette.boldOrange(task.key)}${palette.slate(' — ')}${palette.boldPaper(rest)}`)
    } else {
      pushInset(palette.boldPaper(tLine))
    }
  }

  // 2. Pinned Stage / Owner / Lease metadata
  if (lines.length < height) {
    const humanGated = isHumanGatedTask(task, state.snapshot)
    const stageKind = state.snapshot.board.statuses[task.status]?.kind ?? ''
    const assigneePlain = humanGated
      ? task.assignee_handle
        ? `@${task.assignee_handle} (human)`
        : 'Any human'
      : (task.role ?? 'unassigned')
    const leaseStatus = formatTaskLeaseStatus(task, nowMs)
    const leasePlain = leaseStatus.text

    const stageValStyled =
      stageKind === 'working'
        ? palette.teal(task.status)
        : stageKind === 'human'
          ? palette.amber(task.status)
          : palette.paper(task.status)
    const ownerValStyled = humanGated ? palette.amber(assigneePlain) : palette.paper(assigneePlain)
    const leaseValStyled =
      leaseStatus.tone === 'expired'
        ? palette.boldCoral(leasePlain)
        : leaseStatus.tone === 'active'
          ? palette.teal(leasePlain)
          : palette.slate(leasePlain)

    const singleLinePlain = `Stage: ${task.status} · Owner: ${assigneePlain} · Lease: ${leasePlain}`
    if (visibleLength(singleLinePlain) <= contentWidth) {
      const styled = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}${palette.slate(' · Lease: ')}${leaseValStyled}`
      pushInset(styled)
    } else {
      const rowA = `${palette.slate('Stage: ')}${stageValStyled}${palette.slate(' · Owner: ')}${ownerValStyled}`
      pushInset(truncateText(rowA, contentWidth))
      if (lines.length < height) {
        const rowB = `${palette.slate('Lease: ')}${leaseValStyled}`
        pushInset(truncateText(rowB, contentWidth))
      }
    }
  }

  // 2b. Optional Due / Blockers / Prerequisites metadata
  if (task.due_date && lines.length < height) {
    const duePrefix = 'Due: '
    const dueValue = truncateText(task.due_date, Math.max(1, contentWidth - duePrefix.length))
    pushInset(`${palette.slate(duePrefix)}${palette.amber(dueValue)}`)
  }
  if (task.blockers.length > 0 && lines.length < height) {
    const blockersPrefix = 'Blockers: '
    const blockersValue = truncateText(
      task.blockers.join(', '),
      Math.max(1, contentWidth - blockersPrefix.length),
    )
    pushInset(`${palette.slate(blockersPrefix)}${palette.amber(blockersValue)}`)
  }
  if (task.prerequisites.length > 0 && lines.length < height) {
    const prereqPrefix = 'Prerequisites: '
    const prereqValue = truncateText(
      task.prerequisites.join(', '),
      Math.max(1, contentWidth - prereqPrefix.length),
    )
    pushInset(`${palette.slate(prereqPrefix)}${palette.paper(prereqValue)}`)
  }

  // 3. Pinned Clickable OSC 8 Link
  if (lines.length < height) {
    const url = taskDeepLinkUrl(state.serverUrl, state.projectId, state.boardId, task.id)
    const prefix = 'Link: '
    const urlBudget = Math.max(4, contentWidth - prefix.length)
    const visibleUrl = truncateText(url, urlBudget)
    const formattedUrl = hyperlink ? formatOsc8Hyperlink(url, visibleUrl) : visibleUrl
    pushInset(`${palette.slate(prefix)}${palette.tealHi(formattedUrl)}`)
  }

  // Subtle breathing room between metadata header and Markdown body when vertical space allows
  if (height >= 8 && lines.length < height - 2) {
    lines.push(' '.repeat(width))
  }

  // 4. Scrollable Markdown body (Checkpoint + Description rendered via @earendil-works/pi-tui)
  const bodyBudget = Math.max(0, height - lines.length)
  let scrollLabel = ''
  let maxScrollOffset = 0
  if (bodyBudget > 0) {
    const markdownSource = buildTaskDetailMarkdown(task, state.taskHistory?.[task.id])
    const pane = getSharedMarkdownScrollPane(
      'board_detail',
      palette.depth,
      hyperlink,
      palette.theme,
    )
    pane.setContent(markdownSource, palette.depth, hyperlink, palette.theme)
    const viewport = pane.renderViewport(contentWidth, bodyBudget, state.detailScrollOffset)
    scrollLabel = viewport.scrollLabel
    maxScrollOffset = viewport.maxOffset
    for (const mdLine of viewport.lines) {
      pushInset(mdLine)
    }
  }

  while (lines.length < height) {
    lines.push(' '.repeat(width))
  }
  return { lines, scrollLabel, maxScrollOffset }
}
