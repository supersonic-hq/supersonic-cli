import { formatOsc8Hyperlink } from '../terminal'
import {
  TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT,
  TUI_HUMAN_GATE_TOP_SPACER_MIN_HEIGHT,
  TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT,
  TUI_TOP_BODY_SPACER_MIN_HEIGHT,
  applyOuterHorizontalMargin,
  resolveOuterMarginX,
} from '../tui-layout'
import {
  renderRunnerSetupKeyHints,
  renderRunnerSetupStatusLine,
  renderRunnerSetupViewWithLayout,
  type RunnerSetupHitMap,
} from '../tui-runner-setup'
import { createTuiPalette, resolveColorDepth } from '../tui-theme'
import {
  renderCalendarSnapshot,
  renderCalendarViewWithLayout,
  renderDocsSnapshot,
  renderDocsViewWithLayout,
  renderWorkspaceSwitcher,
  renderWorkspaceSwitcherWithLayout,
} from '../tui-workspace'
import { renderBrandMasthead, selectMastheadLayout } from './brand'
import { offsetCockpitHitMapX } from './hit-map'
import {
  buildDoneToggleHeaderAction,
  renderDetailLines,
  renderHumanGateBanner,
  renderTabStrip,
  renderTabStripWithLayout,
  renderTaskListLines,
  renderTaskRow,
} from './render-board'
import { renderKeyHintsBar } from './render-key-hints'
import { renderBoardListenersStrip } from './render-listeners'
import {
  renderBoardSwitcherOverlay,
  renderConfirmStopBanner,
  renderConfirmTakeoverBanner,
  renderHelpOverlay,
  renderStatusToast,
} from './render-overlays'
import { renderWorkersView, renderWorkersViewWithLayout } from './render-workers'
import {
  getAllTabDisplayCount,
  getCalendarTasks,
  getCockpitTabs,
  getColumnTasks,
  getHumanGatedTasks,
  getSelectedTask,
  getStageDisplayCount,
  isWorkersTabActive,
  taskDeepLinkUrl,
} from './state'
import { renderPaneHeaderRule, renderRule, truncateText, visibleLength } from './text'
import type {
  AnsiPalette,
  CockpitLayoutHitMap,
  CockpitRect,
  CockpitRenderOptions,
  CockpitRenderedFrame,
  CockpitRowHitTarget,
  CockpitScrollPaneHitTarget,
  CockpitStageTabHitTarget,
  CockpitState,
  CockpitViewTabHitTarget,
  CockpitWorkersBoardFilterHitTarget,
} from './types'
import { isMultiBoardWorkersFleet } from './workers-state'

export function renderInteractiveCockpitFrame(
  state: CockpitState,
  width: number,
  height: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  focused = true,
  nowMs?: number,
): CockpitRenderedFrame {
  const safeWidth = Math.max(30, Math.floor(width))
  const safeHeight = Math.max(10, Math.floor(height))
  const outerMarginX = resolveOuterMarginX(safeWidth)
  const innerWidth = Math.max(28, safeWidth - outerMarginX * 2)
  const lines: string[] = []
  const panes: CockpitScrollPaneHitTarget[] = []
  let stageTabs: CockpitStageTabHitTarget[] = []
  let workersBoardFilterTabs: CockpitWorkersBoardFilterHitTarget[] | undefined
  let boardSwitcherBox: CockpitRect | undefined
  let boardSwitcherRows: CockpitRowHitTarget[] | undefined
  let runnerSetupHitMap: RunnerSetupHitMap | undefined
  let doneToggleRect: CockpitRect | undefined
  let emptyDoneToggleRect: CockpitRect | undefined
  let helpBox: CockpitRect | undefined
  let helpMaxScrollOffset: number | undefined
  let confirmStopRect: CockpitRect | undefined
  let confirmTakeoverRect: CockpitRect | undefined

  // Top chrome: brand masthead + primary workspace switcher (1 Board · 2 Docs · 3 Calendar · 4 Workers) + contextual Board stage sub-bar
  const mastheadLayout = selectMastheadLayout(safeWidth, safeHeight, palette.enabled)
  const masthead = renderBrandMasthead(state, innerWidth, palette, mastheadLayout)
  const boardPillRect = masthead.boardPillRect
  lines.push(...masthead.lines)
  lines.push(renderRule(innerWidth, palette))

  const switcherY = lines.length
  const switcher = renderWorkspaceSwitcherWithLayout({
    activeView: state.activeView,
    width: innerWidth,
    palette,
    y: switcherY,
    counts: {
      board: getAllTabDisplayCount(state.snapshot, state.includeDoneInAll, state.stagePagination),
      docs: state.docs.pages.length,
      calendar: state.calendar.events.length,
      workers: state.workers.length,
      pausedRoles: state.pausedRoles.length,
    },
  })
  lines.push(switcher.line)
  const viewTabs: CockpitViewTabHitTarget[] = [...switcher.tabs]

  const inRunnerSetup = Boolean(state.runnerSetup) && !state.showHelp
  const inBoardSwitcher = Boolean(state.boardSwitcher) && !state.showHelp && !inRunnerSetup
  const isFloatingOverlay = state.showHelp || inBoardSwitcher
  const onWorkersTab = isWorkersTabActive(state)
  const inWorkersBody = onWorkersTab && !state.showHelp && !inRunnerSetup && !inBoardSwitcher

  if (state.activeView === 'board' && !inRunnerSetup && !inBoardSwitcher) {
    const stageY = lines.length
    const strip = renderTabStripWithLayout(state, innerWidth, palette, stageY)
    lines.push(strip.line)
    stageTabs = strip.tabs
    if (safeHeight >= 14) {
      const listenersStrip = renderBoardListenersStrip(state, innerWidth, palette, nowMs)
      if (listenersStrip) {
        lines.push(listenersStrip)
      }
    }
  }

  const hasTopBodySpacer = safeHeight >= TUI_TOP_BODY_SPACER_MIN_HEIGHT
  const hasHumanGateTopSpacer = safeHeight >= TUI_HUMAN_GATE_TOP_SPACER_MIN_HEIGHT

  // Optional 1-line Attention Amber human-gate callout when on Board and gates exist
  let humanGateBanner: CockpitRect | undefined
  const gateBanner =
    state.activeView === 'board' &&
    safeHeight >= 16 &&
    !state.showHelp &&
    !inRunnerSetup &&
    !inBoardSwitcher
      ? renderHumanGateBanner(state, innerWidth, palette)
      : null
  if (gateBanner) {
    if (hasHumanGateTopSpacer) {
      lines.push(' '.repeat(innerWidth))
    }
    const bannerY = lines.length
    lines.push(gateBanner)
    humanGateBanner = { x: 0, y: bannerY, width: innerWidth, height: 1 }
    if (hasTopBodySpacer) {
      lines.push(' '.repeat(innerWidth))
    }
  } else if (!isFloatingOverlay && !inWorkersBody && hasTopBodySpacer) {
    // 1-row breathing clearance between top control cluster and workspace body
    // (Workers renders its own Runner strip + Boards filter + single top spacer inside renderWorkersViewWithLayout;
    // floating dialogs manage their own outer vertical breathing and centering).
    lines.push(' '.repeat(innerWidth))
  }

  // Bottom chrome: optional 1-row body→footer buffer + rule (1) + semantic status toast (1) + keycap legend (1)
  const showSeparateHints = safeHeight >= 12
  const footerHeight = showSeparateHints ? 3 : 2
  const hasBottomFooterSpacer =
    !isFloatingOverlay && safeHeight >= TUI_BOTTOM_FOOTER_SPACER_MIN_HEIGHT
  const bodyStartY = lines.length
  const bodyHeight = Math.max(
    1,
    safeHeight - bodyStartY - footerHeight - (hasBottomFooterSpacer ? 1 : 0),
  )

  if (state.showHelp) {
    const help = renderHelpOverlay(
      innerWidth,
      bodyHeight,
      palette,
      state.helpScrollOffset,
      bodyStartY,
      safeWidth,
    )
    lines.push(...help.lines)
    helpBox = help.box
    helpMaxScrollOffset = help.maxScrollOffset
    panes.push({
      kind: 'help_content',
      rect: helpBox,
      maxScrollOffset: help.maxScrollOffset,
    })
  } else if (state.runnerSetup) {
    const setupRendered = renderRunnerSetupViewWithLayout(state.runnerSetup, {
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      originY: bodyStartY,
    })
    lines.push(...setupRendered.lines)
    runnerSetupHitMap = setupRendered.hitMap
  } else if (inBoardSwitcher) {
    const switcherRendered = renderBoardSwitcherOverlay({
      state,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      originY: bodyStartY,
    })
    lines.push(...switcherRendered.lines)
    boardSwitcherBox = switcherRendered.box
    boardSwitcherRows = switcherRendered.rows
  } else if (state.activeView === 'docs') {
    const docsRendered = renderDocsViewWithLayout({
      docs: state.docs,
      serverUrl: state.serverUrl,
      projectId: state.projectId,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      originY: bodyStartY,
      focused,
    })
    lines.push(...docsRendered.lines)
    panes.push(...docsRendered.panes)
  } else if (state.activeView === 'calendar') {
    const calRendered = renderCalendarViewWithLayout({
      calendar: state.calendar,
      snapshot: state.snapshot,
      allTasks: getCalendarTasks(state),
      pages: state.docs.pages,
      serverUrl: state.serverUrl,
      projectId: state.projectId,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      originY: bodyStartY,
    })
    lines.push(...calRendered.lines)
    panes.push(...calRendered.panes)
  } else if (onWorkersTab) {
    const workersRendered = renderWorkersViewWithLayout({
      state,
      width: innerWidth,
      viewportWidth: safeWidth,
      height: bodyHeight,
      palette,
      hyperlink,
      originY: bodyStartY,
      allowTopSpacer: hasTopBodySpacer,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })
    lines.push(...workersRendered.lines)
    panes.push(...workersRendered.panes)
    if (workersRendered.workersBoardFilterTabs.length > 0) {
      workersBoardFilterTabs = workersRendered.workersBoardFilterTabs
    }
  } else {
    const tabs = getCockpitTabs(state.snapshot, state.workers.length, {
      includeDoneInAll: state.includeDoneInAll,
      ...(state.stagePagination ? { stagePagination: state.stagePagination } : {}),
    })
    const activeTab = tabs[Math.max(0, Math.min(tabs.length - 1, state.selectedColumnIndex))]
    const tabTitle = activeTab ? activeTab.label : 'Tasks'
    const isAllTab = activeTab?.kind === 'all'
    const doneToggleAction = isAllTab
      ? buildDoneToggleHeaderAction(state.includeDoneInAll, palette)
      : undefined

    if (state.showDetail && safeWidth >= 110) {
      // Wide terminal: crisp side-by-side split (left = task list, right = detail inspector)
      const leftWidth = Math.floor(innerWidth * 0.56)
      const rightInnerWidth = innerWidth - leftWidth - 3
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const {
        lines: listLines,
        scrollLabel,
        rows: listRows,
        emptyDoneToggleRect: listEmptyToggleRect,
      } = renderTaskListLines({
        state,
        width: leftWidth,
        height: listInnerHeight,
        palette,
        originY: bodyStartY + 1,
      })
      emptyDoneToggleRect = listEmptyToggleRect
      const {
        lines: detailLines,
        scrollLabel: detailScrollLabel,
        maxScrollOffset: detailMaxScrollOffset,
      } = renderDetailLines({
        state,
        width: rightInnerWidth,
        height: listInnerHeight,
        palette,
        hyperlink,
        ...(nowMs !== undefined ? { nowMs } : {}),
      })
      const selectedTask = getSelectedTask(state)
      const leftHeaderRule = renderPaneHeaderRule({
        width: leftWidth,
        palette,
        title: tabTitle,
        meta: scrollLabel,
        ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
      })
      doneToggleRect = leftHeaderRule.actionRect
      const rightHeader = renderRule(
        rightInnerWidth + 1,
        palette,
        selectedTask ? `Detail · ${selectedTask.key}` : 'Detail',
        detailScrollLabel || undefined,
      )
      lines.push(`${leftHeaderRule.line}${palette.border('─┬')}${rightHeader}`)
      for (let i = 0; i < listInnerHeight; i++) {
        const leftRow = listLines[i] ?? ' '.repeat(leftWidth)
        const rightRow = detailLines[i] ?? ' '.repeat(rightInnerWidth)
        lines.push(`${leftRow} ${palette.border('│')} ${rightRow}`)
      }
      panes.push(
        {
          kind: 'board_list',
          rect: { x: 0, y: bodyStartY, width: leftWidth, height: bodyHeight },
          rows: listRows,
        },
        {
          kind: 'board_detail',
          rect: { x: leftWidth + 3, y: bodyStartY, width: rightInnerWidth, height: bodyHeight },
          maxScrollOffset: detailMaxScrollOffset,
        },
      )
    } else if (state.showDetail) {
      // Medium / narrow terminal: fall back to detail-only view with `← Esc` back cue when
      // vertical budget cannot fit both panes cleanly (`bodyHeight < 6`), otherwise stacked split.
      const selectedTask = getSelectedTask(state)
      const detailTitle = selectedTask ? `Detail · ${selectedTask.key}` : 'Detail'

      if (bodyHeight < 6) {
        const detailAreaHeight = Math.max(1, bodyHeight - 1)
        const {
          lines: detailLines,
          scrollLabel: detailScrollLabel,
          maxScrollOffset: detailMaxScrollOffset,
        } = renderDetailLines({
          state,
          width: innerWidth,
          height: detailAreaHeight,
          palette,
          hyperlink,
          ...(nowMs !== undefined ? { nowMs } : {}),
        })
        const fullBackMeta = detailScrollLabel ? `← Esc · ${detailScrollLabel}` : '← Esc'
        const detailBackMeta =
          visibleLength(`${detailTitle} · ${fullBackMeta}`) <= Math.max(1, innerWidth - 5)
            ? fullBackMeta
            : '← Esc'
        lines.push(renderRule(innerWidth, palette, detailTitle, detailBackMeta))
        lines.push(...detailLines)
        panes.push({
          kind: 'board_detail',
          rect: { x: 0, y: bodyStartY, width: innerWidth, height: bodyHeight },
          maxScrollOffset: detailMaxScrollOffset,
        })
      } else {
        const hasSplitSpacer = bodyHeight >= TUI_STACKED_SPLIT_SPACER_MIN_BODY_HEIGHT
        const available = bodyHeight - 2 - (hasSplitSpacer ? 1 : 0)
        const listAreaHeight = Math.max(2, Math.min(available - 2, Math.floor(available * 0.45)))
        const detailAreaHeight = available - listAreaHeight
        const {
          lines: listLines,
          scrollLabel,
          rows: listRows,
          emptyDoneToggleRect: listEmptyToggleRect,
        } = renderTaskListLines({
          state,
          width: innerWidth,
          height: listAreaHeight,
          palette,
          originY: bodyStartY + 1,
        })
        emptyDoneToggleRect = listEmptyToggleRect
        const headerRule = renderPaneHeaderRule({
          width: innerWidth,
          palette,
          title: tabTitle,
          meta: scrollLabel,
          ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
        })
        doneToggleRect = headerRule.actionRect
        lines.push(headerRule.line)
        lines.push(...listLines)
        if (hasSplitSpacer) {
          lines.push(' '.repeat(innerWidth))
        }
        const detailStartY = lines.length
        const {
          lines: detailLines,
          scrollLabel: detailScrollLabel,
          maxScrollOffset: detailMaxScrollOffset,
        } = renderDetailLines({
          state,
          width: innerWidth,
          height: detailAreaHeight,
          palette,
          hyperlink,
          ...(nowMs !== undefined ? { nowMs } : {}),
        })
        lines.push(renderRule(innerWidth, palette, detailTitle, detailScrollLabel || undefined))
        lines.push(...detailLines)
        panes.push(
          {
            kind: 'board_list',
            rect: { x: 0, y: bodyStartY, width: innerWidth, height: listAreaHeight + 1 },
            rows: listRows,
          },
          {
            kind: 'board_detail',
            rect: { x: 0, y: detailStartY, width: innerWidth, height: detailAreaHeight + 1 },
            maxScrollOffset: detailMaxScrollOffset,
          },
        )
      }
    } else {
      // Full-width scrollable task list
      const listInnerHeight = Math.max(1, bodyHeight - 1)
      const {
        lines: listLines,
        scrollLabel,
        rows: listRows,
        emptyDoneToggleRect: listEmptyToggleRect,
      } = renderTaskListLines({
        state,
        width: innerWidth,
        height: listInnerHeight,
        palette,
        originY: bodyStartY + 1,
      })
      emptyDoneToggleRect = listEmptyToggleRect
      const headerRule = renderPaneHeaderRule({
        width: innerWidth,
        palette,
        title: tabTitle,
        meta: scrollLabel,
        ...(doneToggleAction ? { rightAction: doneToggleAction, y: bodyStartY } : {}),
      })
      doneToggleRect = headerRule.actionRect
      lines.push(headerRule.line)
      lines.push(...listLines)
      panes.push({
        kind: 'board_list',
        rect: { x: 0, y: bodyStartY, width: innerWidth, height: bodyHeight },
        rows: listRows,
      })
    }
  }

  if (hasBottomFooterSpacer) {
    lines.push(' '.repeat(innerWidth))
  }

  // Footer
  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(innerWidth, palette))
  if (state.runnerSetup && !state.showHelp) {
    lines.push(renderRunnerSetupStatusLine(state.runnerSetup, innerWidth, palette))
  } else if (state.confirmTakeoverWorker) {
    const bannerY = lines.length
    const banner = renderConfirmTakeoverBanner(
      state.confirmTakeoverWorker,
      innerWidth,
      palette,
      bannerY,
      state.confirmTakeoverWarning,
    )
    lines.push(banner.line)
    confirmTakeoverRect = banner.confirmRect
  } else if (state.confirmStopWorker) {
    const bannerY = lines.length
    const banner = renderConfirmStopBanner(state.confirmStopWorker, innerWidth, palette, bannerY)
    lines.push(banner.line)
    confirmStopRect = banner.confirmRect
  } else {
    lines.push(renderStatusToast(state, innerWidth, palette, footerUpdateNotice))
  }
  if (showSeparateHints) {
    if (state.runnerSetup && !state.showHelp) {
      lines.push(renderRunnerSetupKeyHints(state.runnerSetup, innerWidth, palette))
    } else {
      lines.push(
        renderKeyHintsBar(
          innerWidth,
          palette,
          state.activeView,
          state.showDetail,
          Boolean(state.activeWorkerLog),
          {
            isAllTab: state.activeView === 'board' && state.selectedColumnIndex === 0,
            includeDoneInAll: state.includeDoneInAll,
            hasMultipleBoards: (state.boards?.length ?? 0) > 1,
            isMultiBoardFleet: isMultiBoardWorkersFleet(state),
            boardSwitcherOpen: inBoardSwitcher,
            workerOutputVerbose: Boolean(state.activeWorkerLog?.verboseTools),
            workerOutputRaw: Boolean(state.activeWorkerLog?.rawMode),
          },
        ),
      )
    }
  }

  const rawHitMap: CockpitLayoutHitMap = {
    width: safeWidth,
    height: safeHeight,
    ...(boardPillRect ? { boardPillRect } : {}),
    ...(boardSwitcherBox ? { boardSwitcherBox } : {}),
    ...(boardSwitcherRows ? { boardSwitcherRows } : {}),
    ...(workersBoardFilterTabs ? { workersBoardFilterTabs } : {}),
    ...(runnerSetupHitMap ? { runnerSetupHitMap } : {}),
    viewTabs,
    stageTabs,
    ...(doneToggleRect ? { doneToggleRect } : {}),
    ...(emptyDoneToggleRect ? { emptyDoneToggleRect } : {}),
    ...(humanGateBanner ? { humanGateBanner } : {}),
    panes,
    ...(helpBox ? { helpBox } : {}),
    ...(helpMaxScrollOffset !== undefined ? { helpMaxScrollOffset } : {}),
    ...(confirmStopRect ? { confirmStopRect } : {}),
    ...(confirmTakeoverRect ? { confirmTakeoverRect } : {}),
  }

  return {
    lines: applyOuterHorizontalMargin(lines.slice(0, safeHeight), safeWidth, outerMarginX),
    hitMap: offsetCockpitHitMapX(rawHitMap, outerMarginX),
  }
}

export function renderInteractiveCockpit(
  state: CockpitState,
  width: number,
  height: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  focused = true,
  nowMs?: number,
): string {
  return renderInteractiveCockpitFrame(
    state,
    width,
    height,
    palette,
    hyperlink,
    focused,
    nowMs,
  ).lines.join('\n')
}

export function renderSnapshotCockpit(
  state: CockpitState,
  width: number,
  palette: AnsiPalette,
  hyperlink: boolean,
  nowMs?: number,
): string {
  const safeWidth = Math.max(40, Math.floor(width))
  const lines: string[] = []
  const board = state.snapshot.board
  const formatLink = (url: string) => (hyperlink ? formatOsc8Hyperlink(url) : url)

  const mastheadLayout = selectMastheadLayout(safeWidth, undefined, palette.enabled)
  const masthead = renderBrandMasthead(state, safeWidth, palette, mastheadLayout)
  lines.push(...masthead.lines)
  lines.push(renderRule(safeWidth, palette))
  lines.push(
    renderWorkspaceSwitcher({
      activeView: state.activeView,
      width: safeWidth,
      palette,
      counts: {
        board: getAllTabDisplayCount(state.snapshot, state.includeDoneInAll, state.stagePagination),
        docs: state.docs.pages.length,
        calendar: state.calendar.events.length,
        workers: state.workers.length,
        pausedRoles: state.pausedRoles.length,
      },
    }),
  )

  if (state.activeView === 'docs') {
    lines.push(
      ...renderDocsSnapshot({
        docs: state.docs,
        serverUrl: state.serverUrl,
        projectId: state.projectId,
        width: safeWidth,
        palette,
        hyperlink,
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(renderKeyHintsBar(safeWidth, palette, 'docs'))
    return `${lines.join('\n')}\n`
  }

  if (state.activeView === 'calendar') {
    lines.push(
      ...renderCalendarSnapshot({
        calendar: state.calendar,
        snapshot: state.snapshot,
        allTasks: getCalendarTasks(state),
        pages: state.docs.pages,
        serverUrl: state.serverUrl,
        projectId: state.projectId,
        width: safeWidth,
        palette,
        hyperlink,
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(renderKeyHintsBar(safeWidth, palette, 'calendar'))
    return `${lines.join('\n')}\n`
  }

  if (state.activeView === 'workers') {
    lines.push(
      ...renderWorkersView({
        state,
        width: safeWidth,
        height: 18,
        palette,
        hyperlink,
        ...(nowMs !== undefined ? { nowMs } : {}),
      }),
    )
    const footerUpdateNotice =
      !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
    lines.push(renderRule(safeWidth, palette))
    lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
    lines.push(
      renderKeyHintsBar(safeWidth, palette, 'workers', false, Boolean(state.activeWorkerLog), {
        workerOutputVerbose: Boolean(state.activeWorkerLog?.verboseTools),
        workerOutputRaw: Boolean(state.activeWorkerLog?.rawMode),
      }),
    )
    return `${lines.join('\n')}\n`
  }

  lines.push(renderTabStrip(state, safeWidth, palette))
  const snapshotListenersStrip = renderBoardListenersStrip(state, safeWidth, palette, nowMs)
  if (snapshotListenersStrip) {
    lines.push(snapshotListenersStrip)
  }
  lines.push(renderRule(safeWidth, palette))

  // Human-gated attention list
  const humanGated = getHumanGatedTasks(state)
  if (humanGated.length > 0) {
    lines.push(palette.boldAmber(`Human-Gated Attention (${String(humanGated.length)}):`))
    for (const item of humanGated) {
      const assignee = item.task.assignee_handle ? `@${item.task.assignee_handle}` : 'Any human'
      lines.push(
        `  ! ${item.task.key} [${assignee}] ${truncateText(item.task.title, Math.max(12, safeWidth - 30))} -> ${formatLink(item.deepLink)}`,
      )
    }
    lines.push(renderRule(safeWidth, palette))
  }

  // Board stages and tasks
  for (let colIdx = 0; colIdx < board.stage_order.length; colIdx++) {
    const stage = board.stage_order[colIdx]!
    const tasks = getColumnTasks(state.snapshot, stage)
    const stageCount = getStageDisplayCount(state.snapshot, stage, state.stagePagination)
    const stageCountLabel = stageCount === null ? '·' : String(stageCount)
    const isActiveStage = colIdx + 1 === state.selectedColumnIndex
    const activeColMarker = isActiveStage ? '*' : ' '
    const stageHeader = `${activeColMarker} [${stage}] (${stageCountLabel})`
    lines.push(isActiveStage ? palette.boldOrange(stageHeader) : stageHeader)
    const keyColWidth = tasks.reduce((max, t) => Math.max(max, visibleLength(t.key)), 6)
    for (let taskIdx = 0; taskIdx < tasks.length; taskIdx++) {
      const task = tasks[taskIdx]!
      const selected = isActiveStage && taskIdx === state.selectedTaskIndex
      lines.push(
        renderTaskRow({
          task,
          snapshot: state.snapshot,
          selected,
          showStageBadge: false,
          keyColWidth,
          width: safeWidth,
          palette,
        }).trimEnd(),
      )
    }
  }

  // Task detail & checkpoint view
  const selectedTask = getSelectedTask(state)
  if (state.showDetail && selectedTask) {
    lines.push(renderRule(safeWidth, palette, `Detail · ${selectedTask.key}`))
    lines.push(palette.boldPaper(`${selectedTask.key} — ${selectedTask.title}`))
    lines.push(`  Status: ${selectedTask.status} | Role: ${selectedTask.role ?? 'none'}`)
    if (selectedTask.due_date) {
      lines.push(`  Due: ${selectedTask.due_date}`)
    }
    if (selectedTask.blockers.length > 0) {
      lines.push(`  Blockers: ${selectedTask.blockers.join(', ')}`)
    }
    if (selectedTask.prerequisites.length > 0) {
      lines.push(`  Prerequisites: ${selectedTask.prerequisites.join(', ')}`)
    }
    const detailUrl = taskDeepLinkUrl(
      state.serverUrl,
      state.projectId,
      state.boardId,
      selectedTask.id,
    )
    lines.push(`  Link: ${formatLink(detailUrl)}`)
    lines.push(`  Checkpoint: ${selectedTask.checkpoint ?? '(none)'}`)
    if (selectedTask.description?.trim()) {
      lines.push(`  Description: ${truncateText(selectedTask.description, safeWidth - 15)}`)
    }
  }

  const footerUpdateNotice =
    !masthead.renderedUpdateBadge && state.updateNotice ? state.updateNotice : null
  lines.push(renderRule(safeWidth, palette))
  lines.push(renderStatusToast(state, safeWidth, palette, footerUpdateNotice))
  lines.push(renderKeyHintsBar(safeWidth, palette))
  return `${lines.join('\n')}\n`
}

export function renderCockpitFrame(
  state: CockpitState,
  options: CockpitRenderOptions = {},
): CockpitRenderedFrame {
  const palette = createTuiPalette(resolveColorDepth(options.color), options.theme ?? 'dark')
  const hyperlink = options.hyperlink ?? false
  const width = options.width ?? 90
  const height = options.height ?? 28
  const focused = options.focused ?? true
  return renderInteractiveCockpitFrame(
    state,
    width,
    height,
    palette,
    hyperlink,
    focused,
    options.nowMs,
  )
}

export function renderCockpitLines(
  state: CockpitState,
  options: CockpitRenderOptions = {},
): string[] {
  return renderCockpitFrame(state, options).lines
}

export function renderCockpit(state: CockpitState, options: CockpitRenderOptions = {}): string {
  const palette = createTuiPalette(resolveColorDepth(options.color), options.theme ?? 'dark')
  const hyperlink = options.hyperlink ?? false
  const width = options.width ?? 90

  if (options.interactive || options.height !== undefined) {
    return renderInteractiveCockpit(
      state,
      width,
      options.height ?? 28,
      palette,
      hyperlink,
      options.focused ?? true,
      options.nowMs,
    )
  }

  return renderSnapshotCockpit(state, width, palette, hyperlink, options.nowMs)
}
