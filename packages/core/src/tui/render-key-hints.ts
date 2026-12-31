import type { CockpitWorkspaceView } from '../tui-workspace'
import { truncateText, visibleLength } from './text'
import type { AnsiPalette } from './types'

export function keyHintPairWidth([key, label]: readonly [string, string]): number {
  return visibleLength(key) + 1 + visibleLength(label)
}

export function renderKeyHintsBar(
  width: number,
  palette: AnsiPalette,
  activeView: CockpitWorkspaceView = 'board',
  showDetail = false,
  hasActiveWorkerOutput = false,
  options?: {
    isAllTab?: boolean
    includeDoneInAll?: boolean
    hasMultipleBoards?: boolean
    isMultiBoardFleet?: boolean
    boardSwitcherOpen?: boolean
    workerOutputVerbose?: boolean
    workerOutputRaw?: boolean
  },
): string {
  if (options?.boardSwitcherOpen) {
    const switcherPairs: ReadonlyArray<readonly [string, string]> = [
      ['↑/↓', 'move'],
      ['⏎', 'switch'],
      ['Esc', 'close'],
    ]
    if (!palette.enabled) {
      return truncateText(switcherPairs.map(([k, l]) => `${k} ${l}`).join(' · '), width)
    }
    const sep = ` ${palette.border('·')} `
    return switcherPairs
      .map(([key, label]) => `${palette.boldPaper(key)} ${palette.slate(label)}`)
      .join(sep)
  }

  const onWorkersTab = activeView === 'workers'
  const showDoneHint = activeView === 'board' && Boolean(options?.isAllTab)
  const showBoardSwitcherHint = activeView === 'board' && Boolean(options?.hasMultipleBoards)
  const showWorkersFilterHint = onWorkersTab && Boolean(options?.isMultiBoardFleet)
  const doneHintPair: readonly [string, string] = [
    'd',
    options?.includeDoneInAll ? 'hide done' : 'show done',
  ]
  const boardSwitcherPair: readonly [string, string] = ['b', 'boards']
  const workersFilterPair: readonly [string, string] = ['b', 'filter']
  const workerVerbosePair: readonly [string, string] = [
    'v',
    options?.workerOutputVerbose ? 'compact' : 'verbose',
  ]
  const workerRawPair: readonly [string, string] = [
    'm',
    options?.workerOutputRaw ? 'stream' : 'raw',
  ]
  const pairs: ReadonlyArray<readonly [string, string]> =
    activeView === 'docs'
      ? width >= 110
        ? [
            ['1-4', 'view'],
            ['↑/↓', 'page'],
            ['h/l', 'fold'],
            ['⏎', 'read'],
            ['t', 'sidebar'],
            ['/', 'search'],
            ['J/K/^D/^U', 'scroll'],
            ['o', 'open web'],
            ['?', 'help'],
            ['q', 'quit'],
          ]
        : width >= 82
          ? [
              ['1-4', 'view'],
              ['jk', 'page'],
              ['⏎', 'read'],
              ['t', 'sidebar'],
              ['/', 'search'],
              ['J/K', 'scroll'],
              ['o', 'web'],
              ['q', 'quit'],
            ]
          : [
              ['1-4', 'view'],
              ['⏎', 'read'],
              ['Esc', 'tree'],
              ['/', 'find'],
              ['o', 'web'],
              ['q', 'quit'],
            ]
      : activeView === 'calendar'
        ? width >= 110
          ? [
              ['1-4', 'view'],
              ['↑/↓/jk', 'agenda'],
              ['⏎', 'jump doc/task'],
              ['Tab', 'next link'],
              ['a', 'past/upcoming'],
              ['o', 'open web'],
              ['r', 'refresh'],
              ['?', 'help'],
              ['q', 'quit'],
            ]
          : width >= 82
            ? [
                ['1-4', 'view'],
                ['jk', 'agenda'],
                ['⏎', 'jump'],
                ['a', 'past'],
                ['o', 'web'],
                ['?', 'help'],
                ['q', 'quit'],
              ]
            : [
                ['1-4', 'view'],
                ['jk', 'move'],
                ['⏎', 'jump'],
                ['a', 'past'],
                ['o', 'web'],
                ['q', 'quit'],
              ]
        : onWorkersTab
          ? hasActiveWorkerOutput
            ? width >= 110
              ? [
                  ['Esc', 'back'],
                  workerVerbosePair,
                  workerRawPair,
                  ['J/K/^D/^U', 'scroll'],
                  ['G', 'bottom'],
                  ['a', 'take over'],
                  ['s', 'stop'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 80
                ? [
                    ['Esc', 'back'],
                    workerVerbosePair,
                    workerRawPair,
                    ['J/K/^D/^U', 'scroll'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : width >= 48
                  ? [
                      ['Esc', 'back'],
                      ['jk/^D/^U', 'scroll'],
                      ['s', 'stop'],
                      ['v', options?.workerOutputVerbose ? 'cmp' : 'full'],
                      ['m', options?.workerOutputRaw ? 'fmt' : 'raw'],
                      ['a', 'take over'],
                      ['G', 'bottom'],
                    ]
                  : [
                      ['Esc', 'back'],
                      ['a', 'take over'],
                      ['s', 'stop'],
                      ['v', options?.workerOutputVerbose ? 'cmp' : 'full'],
                      ['m', options?.workerOutputRaw ? 'fmt' : 'raw'],
                      ['jk', 'scroll'],
                      ['G', 'bottom'],
                    ]
            : width >= 110
              ? [
                  ['1-4', 'view'],
                  ['↑/↓', 'select'],
                  ...(showWorkersFilterHint ? [workersFilterPair] : []),
                  ['f', 'log'],
                  ['e', 'expand'],
                  ['a', 'take over'],
                  ['s', 'stop'],
                  ['u', 'resume'],
                  ['J/K/^D/^U', 'scroll'],
                  ['R', 'runner'],
                  ['C', 'config'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 80
                ? [
                    ['↑↓', 'select'],
                    ...(showWorkersFilterHint ? [workersFilterPair] : []),
                    ['f', 'log'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['u', 'resume'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ...(showWorkersFilterHint ? [workersFilterPair] : []),
                    ['f', 'log'],
                    ['a', 'take over'],
                    ['s', 'stop'],
                    ['u', 'resume'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
          : showDetail
            ? width >= 114
              ? [
                  ['1-4', 'view'],
                  ['↑/↓/jk', 'task'],
                  ['J/K/^D/^U', 'scroll detail'],
                  ['PgUp/Dn', 'page'],
                  ['Esc', 'close'],
                  ['x', 'launch'],
                  ['o', 'open'],
                  ['R', 'runner'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 82
                ? [
                    ['jk', 'task'],
                    ['J/K/^D/^U', 'scroll'],
                    ['Esc', 'close'],
                    ['o', 'open'],
                    ['x', 'run'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ['jk', 'task'],
                    ['Esc', 'close'],
                    ['J/K', 'scroll'],
                    ['o', 'open'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
            : width >= 114
              ? [
                  ['1-4', 'view'],
                  ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                  ['←/→/Tab', 'stage'],
                  ['↑/↓/jk', 'move'],
                  ...(showDoneHint ? [doneHintPair] : []),
                  ['⏎', 'detail'],
                  ['x', 'launch'],
                  ['o', 'open'],
                  ['r', 'refresh'],
                  ['R', 'runner'],
                  ['C', 'config'],
                  ['?', 'help'],
                  ['q', 'quit'],
                ]
              : width >= 88
                ? [
                    ['1-4', 'view'],
                    ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                    ['←→/Tab', 'stage'],
                    ['↑↓', 'move'],
                    ...(showDoneHint ? [doneHintPair] : []),
                    ['⏎', 'detail'],
                    ['x', 'run'],
                    ['o', 'open'],
                    ['R', 'runner'],
                    ['?', 'help'],
                    ['q', 'quit'],
                  ]
                : [
                    ['1-4', 'view'],
                    ...(showBoardSwitcherHint ? [boardSwitcherPair] : []),
                    ['←→', 'stage'],
                    ...(showDoneHint ? [['d', 'done'] as const] : []),
                    ['↑↓', 'nav'],
                    ['⏎', 'info'],
                    ['x', 'run'],
                    ['q', 'quit'],
                  ]

  // Always pin critical session exits (`? help`, `q quit`) at the trailing end so
  // secondary shortcuts drop cleanly before session controls at any terminal width.
  const secondaryPairs = pairs.filter(([k]) => k !== '?' && k !== 'q')
  const pinnedCandidates: ReadonlyArray<readonly [string, string]> = [
    ['?', 'help'],
    ['q', 'quit'],
  ]
  const sepPlain = ' · '
  const sepW = sepPlain.length

  const pinnedPairs: Array<readonly [string, string]> = []
  const helpQuitWidth =
    keyHintPairWidth(pinnedCandidates[0]!) + sepW + keyHintPairWidth(pinnedCandidates[1]!)
  const quitOnlyWidth = keyHintPairWidth(pinnedCandidates[1]!)
  if (helpQuitWidth <= width) {
    pinnedPairs.push(pinnedCandidates[0]!, pinnedCandidates[1]!)
  } else if (quitOnlyWidth <= width) {
    pinnedPairs.push(pinnedCandidates[1]!)
  }

  const pinnedWidth =
    pinnedPairs.length === 0
      ? 0
      : pinnedPairs.reduce((sum, p, idx) => sum + (idx > 0 ? sepW : 0) + keyHintPairWidth(p), 0)

  const selectedPairs: Array<readonly [string, string]> = []
  let used = 0
  for (const pair of secondaryPairs) {
    const itemW = keyHintPairWidth(pair)
    const leadingW = used + (used > 0 ? sepW : 0) + itemW
    const totalWithPinned = leadingW + (pinnedWidth > 0 ? sepW + pinnedWidth : 0)
    if (totalWithPinned > width) {
      break
    }
    selectedPairs.push(pair)
    used = leadingW
  }
  selectedPairs.push(...pinnedPairs)

  if (!palette.enabled) {
    const plain = selectedPairs.map(([k, label]) => `${k} ${label}`).join(sepPlain)
    return truncateText(plain, width)
  }

  const sep = ` ${palette.border('·')} `
  return (
    selectedPairs
      .map(([key, label]) => `${palette.boldPaper(key)} ${palette.slate(label)}`)
      .join(sep) || truncateText(pairs.map(([k, l]) => `${k} ${l}`).join(sepPlain), width)
  )
}
