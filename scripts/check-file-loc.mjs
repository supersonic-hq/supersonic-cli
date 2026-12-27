import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAX_FILE_LOC = 1200
export const DEFAULT_BASELINE_PATH = 'scripts/file-loc-baseline.json'
export const TIGHTEN_COMMAND = 'bun run lint:loc:tighten'

const INCLUDE_PATTERN =
  /^(?:packages|plugins|scripts|tools|docker)\/.*\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|css|sh|lua)$/

const EXCLUDE_PATTERNS = [
  /(?:^|\/)(?:test|tests|testing|e2e|integration)\//,
  /(?:^|\/)[^/]+\.test\.[^/]+$/,
  /(?:^|\/)[^/]+\.spec\.[^/]+$/,
  /(?:^|\/)[^/]+_test\.lua$/,
  /^packages\/cli\/assets\//,
  /^plugins\/[^/]+\/types\//,
  /^plugins\/herdr\/mods\/(?:.+\/)?gpui-kit\.d\.ts$/,
]

function compareStrings(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function normalizeRelPath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '')
}

export function isInScopeFile(filePath) {
  const normalized = normalizeRelPath(filePath)
  if (!INCLUDE_PATTERN.test(normalized)) return false
  return !EXCLUDE_PATTERNS.some((pattern) => pattern.test(normalized))
}

export function countPhysicalLines(content) {
  const length = content.length
  if (length === 0) return 0

  let lines = 0
  if (typeof content === 'string') {
    for (let i = 0; i < length; i += 1) {
      if (content.charCodeAt(i) === 10) lines += 1
    }
    return content.charCodeAt(length - 1) === 10 ? lines : lines + 1
  }

  for (let i = 0; i < length; i += 1) {
    if (content[i] === 10) lines += 1
  }
  return content[length - 1] === 10 ? lines : lines + 1
}

export function resolveRepoRoot(cwd = process.cwd()) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
  })
  if (result.error) {
    throw new Error(`Failed to run git rev-parse: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(
      `Failed to resolve git repository root from ${cwd}: ${(result.stderr || '').trim()}`,
    )
  }
  return result.stdout.trim()
}

export function listRepoFiles(repoRoot) {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  if (result.error) {
    throw new Error(`Failed to run git ls-files: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`git ls-files exited with ${result.status}: ${(result.stderr || '').trim()}`)
  }

  const unique = new Set()
  for (const rawPath of result.stdout.split('\0')) {
    if (!rawPath) continue
    const relPath = normalizeRelPath(rawPath)
    const fullPath = resolve(repoRoot, relPath)
    let stats
    try {
      stats = statSync(fullPath)
    } catch {
      continue
    }
    if (!stats.isFile()) continue
    unique.add(relPath)
  }

  return [...unique].toSorted(compareStrings)
}

export function loadBaseline(baselineFullPath) {
  let raw
  try {
    raw = readFileSync(baselineFullPath, 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to read baseline file ${baselineFullPath}: ${message}`, {
      cause: error,
    })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to parse baseline JSON ${baselineFullPath}: ${message}`, {
      cause: error,
    })
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Baseline file ${baselineFullPath} must contain a JSON object.`)
  }

  return { baseline: parsed, raw }
}

export function sortBaseline(baseline) {
  const sorted = {}
  for (const key of Object.keys(baseline).toSorted(compareStrings)) {
    sorted[key] = baseline[key]
  }
  return sorted
}

export function formatBaseline(baseline) {
  return `${JSON.stringify(sortBaseline(baseline), null, 2)}\n`
}

export function evaluateFileLoc({
  fileLineCounts,
  baseline,
  maxLines = MAX_FILE_LOC,
  tighten = false,
}) {
  const counts =
    fileLineCounts instanceof Map
      ? fileLineCounts
      : new Map(Object.entries(fileLineCounts).map(([k, v]) => [normalizeRelPath(k), v]))

  const errors = []
  const tightened = []
  const nextBaseline = {}
  let hasInvalidBaseline = false

  for (const file of Object.keys(baseline).toSorted(compareStrings)) {
    const ceiling = baseline[file]
    if (typeof ceiling !== 'number' || !Number.isInteger(ceiling) || ceiling <= maxLines) {
      hasInvalidBaseline = true
      errors.push({
        kind: 'invalid-baseline',
        file,
        baseline: ceiling,
        message: `${file}: invalid baseline entry ${JSON.stringify(ceiling)} (must be an integer > ${maxLines})`,
      })
      continue
    }

    if (!counts.has(file)) {
      if (tighten) {
        tightened.push({ kind: 'removed', file, from: ceiling, reason: 'stale' })
      } else {
        errors.push({
          kind: 'stale-baseline',
          file,
          baseline: ceiling,
          message: `${file}: stale baseline entry (${ceiling} lines) — file was deleted or is out of scope; run \`${TIGHTEN_COMMAND}\``,
        })
      }
      continue
    }

    const lines = counts.get(file)
    if (lines > ceiling) {
      nextBaseline[file] = ceiling
      errors.push({
        kind: 'baseline-exceeded',
        file,
        lines,
        baseline: ceiling,
        message: `${file}: ${lines} lines exceeds baseline ceiling of ${ceiling} (+${lines - ceiling})`,
      })
    } else if (lines === ceiling) {
      nextBaseline[file] = ceiling
    } else if (lines > maxLines) {
      if (tighten) {
        nextBaseline[file] = lines
        tightened.push({ kind: 'lowered', file, from: ceiling, to: lines })
      } else {
        nextBaseline[file] = ceiling
        errors.push({
          kind: 'baseline-shrink',
          file,
          lines,
          baseline: ceiling,
          message: `${file}: shrunk to ${lines} lines (baseline ${ceiling}, -${ceiling - lines}); run \`${TIGHTEN_COMMAND}\` to lock in the lower ceiling`,
        })
      }
    } else if (tighten) {
      tightened.push({ kind: 'removed', file, from: ceiling, to: lines, reason: 'resolved' })
    } else {
      nextBaseline[file] = ceiling
      errors.push({
        kind: 'baseline-resolved',
        file,
        lines,
        baseline: ceiling,
        message: `${file}: now ${lines} lines (<= ${maxLines}, baseline ${ceiling}); run \`${TIGHTEN_COMMAND}\` to remove it from the baseline`,
      })
    }
  }

  for (const file of [...counts.keys()].toSorted(compareStrings)) {
    if (Object.hasOwn(baseline, file)) continue
    const lines = counts.get(file)
    if (lines > maxLines) {
      errors.push({
        kind: 'exceeds-limit',
        file,
        lines,
        message: `${file}: ${lines} lines exceeds max ${maxLines} (+${lines - maxLines})`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    tightened,
    nextBaseline: sortBaseline(nextBaseline),
    hasInvalidBaseline,
  }
}

export function runCheckFileLoc({
  repoRoot,
  baselinePath = DEFAULT_BASELINE_PATH,
  maxLines = MAX_FILE_LOC,
  tighten = false,
}) {
  const baselineFullPath = resolve(repoRoot, baselinePath)
  const { baseline, raw } = loadBaseline(baselineFullPath)
  const allFiles = listRepoFiles(repoRoot)
  const fileLineCounts = new Map()

  for (const relPath of allFiles) {
    if (!isInScopeFile(relPath)) continue
    const content = readFileSync(resolve(repoRoot, relPath))
    fileLineCounts.set(relPath, countPhysicalLines(content))
  }

  const evaluation = evaluateFileLoc({
    fileLineCounts,
    baseline,
    maxLines,
    tighten,
  })

  let baselineUpdated = false
  if (tighten && !evaluation.hasInvalidBaseline) {
    const formatted = formatBaseline(evaluation.nextBaseline)
    if (formatted !== raw) {
      writeFileSync(baselineFullPath, formatted, 'utf8')
      baselineUpdated = true
    }
  }

  return {
    ...evaluation,
    checkedCount: fileLineCounts.size,
    baselineUpdated,
  }
}

export function parseCliArgs(argv) {
  let tighten = false
  let help = false

  for (const arg of argv) {
    if (arg === '--tighten') {
      tighten = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return { tighten, help }
}

function main(argv) {
  let options
  try {
    options = parseCliArgs(argv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`check-file-loc: ${message}`)
    console.error('Usage: node scripts/check-file-loc.mjs [--tighten]')
    return 1
  }

  if (options.help) {
    console.log('Usage: node scripts/check-file-loc.mjs [--tighten]')
    return 0
  }

  let result
  try {
    const repoRoot = resolveRepoRoot(process.cwd())
    result = runCheckFileLoc({ repoRoot, tighten: options.tighten })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`check-file-loc: ${message}`)
    return 1
  }

  for (const change of result.tightened) {
    if (change.kind === 'lowered') {
      console.log(`Tightened ${change.file}: ${change.from} -> ${change.to}`)
    } else {
      console.log(`Removed ${change.file} from baseline (was ${change.from})`)
    }
  }

  if (!result.ok) {
    console.error(
      `File LOC check failed (${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}):`,
    )
    for (const err of result.errors) {
      console.error(`  - ${err.message}`)
    }
    return 1
  }

  const remaining = Object.keys(result.nextBaseline).length
  console.log(
    `File LOC check passed: ${result.checkedCount} in-scope files checked (max ${MAX_FILE_LOC}, ${remaining} baselined).`,
  )
  return 0
}

function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectRun()) {
  process.exitCode = main(process.argv.slice(2))
}
