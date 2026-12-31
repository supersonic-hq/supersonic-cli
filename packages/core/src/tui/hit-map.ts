import { shiftRectX } from '../tui-layout'
import type { RunnerSetupHitMap } from '../tui-runner-setup'
import type { CockpitLayoutHitMap, CockpitRect } from './types'

export function rectContains(rect: CockpitRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
}

export function offsetRunnerSetupHitMapX(hitMap: RunnerSetupHitMap, dx: number): RunnerSetupHitMap {
  if (dx === 0) {
    return hitMap
  }
  return {
    boardTabs: hitMap.boardTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    ...(hitMap.boardEnabledRect
      ? { boardEnabledRect: shiftRectX(hitMap.boardEnabledRect, dx) }
      : {}),
    roleRows: hitMap.roleRows.map((row) => ({
      roleIndex: row.roleIndex,
      rowRect: shiftRectX(row.rowRect, dx),
      ...(row.enabledRect ? { enabledRect: shiftRectX(row.enabledRect, dx) } : {}),
      ...(row.agentRect ? { agentRect: shiftRectX(row.agentRect, dx) } : {}),
      ...(row.modelRect ? { modelRect: shiftRectX(row.modelRect, dx) } : {}),
      ...(row.thinkingRect ? { thinkingRect: shiftRectX(row.thinkingRect, dx) } : {}),
      ...(row.concurrencyRect ? { concurrencyRect: shiftRectX(row.concurrencyRect, dx) } : {}),
      ...(row.concurrencyDecrementRect
        ? { concurrencyDecrementRect: shiftRectX(row.concurrencyDecrementRect, dx) }
        : {}),
      ...(row.concurrencyIncrementRect
        ? { concurrencyIncrementRect: shiftRectX(row.concurrencyIncrementRect, dx) }
        : {}),
      ...(row.worktreeRect ? { worktreeRect: shiftRectX(row.worktreeRect, dx) } : {}),
    })),
    ...(hitMap.permissionsRect ? { permissionsRect: shiftRectX(hitMap.permissionsRect, dx) } : {}),
    ...(hitMap.globalConcurrencyRect
      ? { globalConcurrencyRect: shiftRectX(hitMap.globalConcurrencyRect, dx) }
      : {}),
    ...(hitMap.globalConcurrencyDecrementRect
      ? {
          globalConcurrencyDecrementRect: shiftRectX(hitMap.globalConcurrencyDecrementRect, dx),
        }
      : {}),
    ...(hitMap.globalConcurrencyIncrementRect
      ? {
          globalConcurrencyIncrementRect: shiftRectX(hitMap.globalConcurrencyIncrementRect, dx),
        }
      : {}),
    ...(hitMap.agentPickerRows
      ? {
          agentPickerRows: hitMap.agentPickerRows.map((row) => ({
            ...row,
            rect: shiftRectX(row.rect, dx),
          })),
        }
      : {}),
    ...(hitMap.modelPickerRows
      ? {
          modelPickerRows: hitMap.modelPickerRows.map((row) => ({
            ...row,
            rect: shiftRectX(row.rect, dx),
          })),
        }
      : {}),
    ...(hitMap.thinkingPickerRows
      ? {
          thinkingPickerRows: hitMap.thinkingPickerRows.map((row) => ({
            ...row,
            rect: shiftRectX(row.rect, dx),
          })),
        }
      : {}),
  }
}

export function offsetCockpitHitMapX(hitMap: CockpitLayoutHitMap, dx: number): CockpitLayoutHitMap {
  if (dx === 0) {
    return hitMap
  }
  return {
    width: hitMap.width,
    height: hitMap.height,
    ...(hitMap.boardPillRect ? { boardPillRect: shiftRectX(hitMap.boardPillRect, dx) } : {}),
    ...(hitMap.boardSwitcherBox
      ? { boardSwitcherBox: shiftRectX(hitMap.boardSwitcherBox, dx) }
      : {}),
    ...(hitMap.boardSwitcherRows ? { boardSwitcherRows: hitMap.boardSwitcherRows } : {}),
    ...(hitMap.workersBoardFilterTabs
      ? {
          workersBoardFilterTabs: hitMap.workersBoardFilterTabs.map((t) => ({
            ...t,
            rect: shiftRectX(t.rect, dx),
          })),
        }
      : {}),
    ...(hitMap.runnerSetupHitMap
      ? { runnerSetupHitMap: offsetRunnerSetupHitMapX(hitMap.runnerSetupHitMap, dx) }
      : {}),
    viewTabs: hitMap.viewTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    stageTabs: hitMap.stageTabs.map((t) => ({ ...t, rect: shiftRectX(t.rect, dx) })),
    ...(hitMap.doneToggleRect ? { doneToggleRect: shiftRectX(hitMap.doneToggleRect, dx) } : {}),
    ...(hitMap.emptyDoneToggleRect
      ? { emptyDoneToggleRect: shiftRectX(hitMap.emptyDoneToggleRect, dx) }
      : {}),
    ...(hitMap.humanGateBanner ? { humanGateBanner: shiftRectX(hitMap.humanGateBanner, dx) } : {}),
    panes: hitMap.panes.map((pane) => ({
      ...pane,
      rect: shiftRectX(pane.rect, dx),
      ...(pane.workerRows
        ? {
            workerRows: pane.workerRows.map((wr) =>
              wr.resumeRect ? { ...wr, resumeRect: shiftRectX(wr.resumeRect, dx) } : wr,
            ),
          }
        : {}),
    })),
    ...(hitMap.helpBox ? { helpBox: shiftRectX(hitMap.helpBox, dx) } : {}),
    ...(hitMap.helpMaxScrollOffset !== undefined
      ? { helpMaxScrollOffset: hitMap.helpMaxScrollOffset }
      : {}),
    ...(hitMap.confirmStopRect ? { confirmStopRect: shiftRectX(hitMap.confirmStopRect, dx) } : {}),
    ...(hitMap.confirmTakeoverRect
      ? { confirmTakeoverRect: shiftRectX(hitMap.confirmTakeoverRect, dx) }
      : {}),
  }
}
