import { stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { TuiPalette } from './tui-theme'

export type CockpitWorkspaceView = 'board' | 'docs' | 'calendar' | 'workers'

export const WORKSPACE_VIEWS: readonly {
  readonly id: CockpitWorkspaceView
  readonly key: string
  readonly label: string
}[] = [
  { id: 'board', key: '1', label: 'Board' },
  { id: 'docs', key: '2', label: 'Docs' },
  { id: 'calendar', key: '3', label: 'Calendar' },
  { id: 'workers', key: '4', label: 'Workers' },
]

export type WorkspacePalette = TuiPalette

export interface WorkspaceRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WorkspaceViewTabHitTarget {
  readonly view: CockpitWorkspaceView
  readonly rect: WorkspaceRect
}

export interface WorkspaceRowHitTarget {
  readonly y: number
  readonly index: number
}

export interface WorkspacePaneHitTarget {
  readonly kind: 'docs_tree' | 'docs_reader' | 'calendar_agenda' | 'calendar_detail'
  readonly rect: WorkspaceRect
  readonly maxScrollOffset?: number
  readonly rows?: readonly WorkspaceRowHitTarget[]
}

export interface WorkspaceSwitcherRenderResult {
  readonly line: string
  readonly tabs: readonly WorkspaceViewTabHitTarget[]
}

export function padRight(text: string, width: number): string {
  const vis = visibleWidth(text)
  if (vis >= width) {
    return truncateToWidth(text, width, '…')
  }
  return `${text}${' '.repeat(width - vis)}`
}

export function fitLine(text: string, width: number): string {
  const clamped = visibleWidth(text) > width ? truncateToWidth(text, width, '…') : text
  const vis = visibleWidth(clamped)
  return vis < width ? `${clamped}${' '.repeat(width - vis)}` : clamped
}

export function renderSectionRule(
  width: number,
  palette: WorkspacePalette,
  title?: string,
  meta?: string,
): string {
  if (!title) {
    return palette.border('─'.repeat(Math.max(1, width)))
  }
  const hasMeta = Boolean(meta && meta.length > 0)
  const metaSuffix = hasMeta ? ` · ${meta}` : ''
  const maxLabelWidth = Math.max(1, width - 5)
  const combinedPlain = `${title}${metaSuffix}`

  let styled: string
  let labelW: number
  if (visibleWidth(combinedPlain) <= maxLabelWidth) {
    styled = hasMeta
      ? `${palette.boldPaper(title)}${palette.slate(` · ${meta}`)}`
      : palette.boldPaper(title)
    labelW = visibleWidth(combinedPlain)
  } else {
    const clipped = truncateToWidth(combinedPlain, maxLabelWidth, '…')
    styled = palette.boldPaper(clipped)
    labelW = visibleWidth(clipped)
  }

  const remaining = Math.max(0, width - labelW - 4)
  return `${palette.border('──')} ${styled} ${palette.border('─'.repeat(remaining))}`
}

export function renderWorkspaceSwitcherWithLayout(params: {
  activeView: CockpitWorkspaceView
  width: number
  palette: WorkspacePalette
  y?: number
  counts?: {
    board?: number
    docs?: number
    calendar?: number
    workers?: number
    pausedRoles?: number
  }
}): WorkspaceSwitcherRenderResult {
  const { activeView, width, palette, counts } = params
  const y = params.y ?? 0
  const compact = width < 68

  const parts = WORKSPACE_VIEWS.map((view) => {
    const isActive = view.id === activeView
    const count = counts?.[view.id]
    const showCount = !compact && count !== undefined && (view.id === 'workers' ? count > 0 : false)
    const countText = showCount ? ` ${String(count)}` : ''
    const pausedSuffix =
      view.id === 'workers' && (counts?.pausedRoles ?? 0) > 0
        ? palette.enabled
          ? ` ▲${String(counts?.pausedRoles)}`
          : `!${String(counts?.pausedRoles)}`
        : ''

    let styled: string
    if (!palette.enabled) {
      styled = isActive
        ? `[${view.key} ${view.label}${countText}${pausedSuffix}]`
        : `${view.key} ${view.label}${countText}${pausedSuffix}`
    } else if (isActive) {
      styled = `${palette.boldOrange(view.key)} ${palette.underline(palette.boldPaper(view.label))}${showCount ? palette.boldTeal(countText) : ''}${pausedSuffix ? palette.boldAmber(pausedSuffix) : ''}`
    } else {
      styled = `${palette.slate(view.key)} ${palette.slate(view.label)}${showCount ? palette.teal(countText) : ''}${pausedSuffix ? palette.amber(pausedSuffix) : ''}`
    }
    return { view: view.id, styled, width: visibleWidth(styled) }
  })

  const sep = palette.enabled ? ` ${palette.border('·')} ` : ' · '
  const sepWidth = 3
  const tabs: WorkspaceViewTabHitTarget[] = []
  let cursorX = 0
  for (const part of parts) {
    if (cursorX >= width) {
      break
    }
    const clampedW = Math.max(0, Math.min(part.width, width - cursorX))
    if (clampedW > 0) {
      tabs.push({
        view: part.view,
        rect: { x: cursorX, y, width: clampedW, height: 1 },
      })
    }
    cursorX += part.width + sepWidth
  }

  const joined = parts.map((p) => p.styled).join(sep)
  if (visibleWidth(joined) <= width) {
    return { line: joined, tabs }
  }
  const clipped = truncateToWidth(joined, width, '…')
  return {
    line: palette.enabled ? clipped : stripTerminalSequences(clipped),
    tabs,
  }
}

export function renderWorkspaceSwitcher(params: {
  activeView: CockpitWorkspaceView
  width: number
  palette: WorkspacePalette
  counts?: {
    board?: number
    docs?: number
    calendar?: number
    workers?: number
    pausedRoles?: number
  }
}): string {
  return renderWorkspaceSwitcherWithLayout(params).line
}
