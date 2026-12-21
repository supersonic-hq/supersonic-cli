import { execFile } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type SetupTarget = 'herdr' | 'orca' | 'rex'

export const SETUP_TARGETS: readonly SetupTarget[] = ['herdr', 'orca', 'rex']

export interface ExternalCommandResult {
  ok: boolean
  notFound?: boolean
  exitCode: number
  stdout: string
  stderr: string
}

export type SetupCommandRunner = (
  bin: string,
  args: readonly string[],
) => Promise<ExternalCommandResult>

export interface SetupOptions {
  target: SetupTarget
  dryRun?: boolean
  force?: boolean
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  assetsDir?: string
  runCommand?: SetupCommandRunner
}

export interface SetupResult {
  exitCode: number
  stdout: string
  stderr: string
}

interface PlannedCopy {
  src: string
  dest: string
  action: 'create' | 'unchanged' | 'overwrite' | 'conflict'
}

export const SETUP_HELP_TEXT = `Usage:
  supersonic setup <herdr|orca|rex> [options]

Targets:
  herdr    Install the herdr-app GPUI mod and hc (herdr-core) templates
  orca     Extract the pre-built Orca v2 plugin bundle to ~/.local/share/supersonic/plugins/orca
  rex      Install the Rex Lua 5.1 modules to ~/.config/rex/plugins/supersonic/lua

Options:
  --dry-run   Preview file changes and checks without modifying disk or running host CLIs
  --force     Overwrite existing modified files
  -h, --help  Show help for setup
`

export function isSetupTarget(value: string | undefined): value is SetupTarget {
  return value === 'herdr' || value === 'orca' || value === 'rex'
}

export function resolveAssetsDir(override?: string): string {
  if (override) {
    return resolve(override)
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  return resolve(moduleDir, '..', 'assets')
}

function resolveConfigHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env['XDG_CONFIG_HOME']?.trim()
  return xdg ? resolve(xdg) : join(homeDir, '.config')
}

function resolveDataHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env['XDG_DATA_HOME']?.trim()
  return xdg ? resolve(xdg) : join(homeDir, '.local', 'share')
}

function resolveHerdrAppDir(configHome: string, env: NodeJS.ProcessEnv): string {
  const override = env['HERDR_APP_HOME']?.trim()
  return override ? resolve(override) : join(configHome, 'herdr-app')
}

export const HERDR_TOGGLE_PALETTE_TITLE = 'Supersonic: Toggle Panel'
export const HERDR_TOGGLE_CLI_FALLBACK = 'herdr-app do mod.open --name supersonic'
export const HERDR_TOGGLE_ACTION = 'mod.open:supersonic'

export function defaultHerdrToggleChord(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? 'cmd-shift-s' : 'ctrl-shift-s'
}

type HerdrKeysPlan =
  | {
      status: 'add'
      keysPath: string
      chord: string
      nextContent: string
    }
  | {
      status: 'already_bound'
      keysPath: string
      section: string
      chord: string
    }
  | {
      status: 'conflict'
      keysPath: string
      chord: string
      existingAction: string
    }
  | {
      status: 'missing'
      keysPath: string
      chord: string
    }
  | {
      status: 'invalid'
      keysPath: string
      chord: string
      reason: string
    }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSupersonicModOpenAction(action: unknown): boolean {
  if (typeof action === 'string') {
    return action.trim() === HERDR_TOGGLE_ACTION
  }
  if (!isPlainRecord(action)) {
    return false
  }
  const command = action['command']
  const args = action['args']
  return command === 'mod.open' && isPlainRecord(args) && args['name'] === 'supersonic'
}

function formatKeyAction(action: unknown): string {
  if (typeof action === 'string') {
    return JSON.stringify(action)
  }
  return JSON.stringify(action)
}

/**
 * Plan a non-destructive merge of the Supersonic toggle shortcut into an existing Herdr
 * `keys.json`. Per Herdr's `AGENTS.md`, `keys.json` is the complete keymap (any file present
 * replaces Herdr's built-in defaults), so a missing file is never created here.
 */
function planHerdrKeysUpdate(keysPath: string, chord: string): HerdrKeysPlan {
  if (!existsSync(keysPath)) {
    return { status: 'missing', keysPath, chord }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(keysPath, 'utf8'))
  } catch {
    return {
      status: 'invalid',
      keysPath,
      chord,
      reason: 'could not parse existing keys.json as JSON',
    }
  }

  if (!isPlainRecord(parsed)) {
    return {
      status: 'invalid',
      keysPath,
      chord,
      reason: 'expected a top-level JSON object in keys.json',
    }
  }

  for (const [sectionName, sectionValue] of Object.entries(parsed)) {
    if (!isPlainRecord(sectionValue)) {
      continue
    }
    for (const [existingChord, existingAction] of Object.entries(sectionValue)) {
      if (isSupersonicModOpenAction(existingAction)) {
        return {
          status: 'already_bound',
          keysPath,
          section: sectionName,
          chord: existingChord,
        }
      }
    }
  }

  const rawGlobal = parsed['global']
  if (rawGlobal !== undefined && !isPlainRecord(rawGlobal)) {
    return {
      status: 'invalid',
      keysPath,
      chord,
      reason: 'expected "global" section in keys.json to be a JSON object',
    }
  }

  const globalSection: Record<string, unknown> = rawGlobal ? { ...rawGlobal } : {}
  if (Object.hasOwn(globalSection, chord)) {
    return {
      status: 'conflict',
      keysPath,
      chord,
      existingAction: formatKeyAction(globalSection[chord]),
    }
  }

  globalSection[chord] = HERDR_TOGGLE_ACTION
  const updated: Record<string, unknown> = {
    ...parsed,
    global: globalSection,
  }

  return {
    status: 'add',
    keysPath,
    chord,
    nextContent: `${JSON.stringify(updated, null, 2)}\n`,
  }
}

function formatHerdrKeysAction(plan: HerdrKeysPlan, dryRun: boolean): string {
  const prefix = dryRun ? '[dry-run] ' : ''
  if (plan.status === 'add') {
    return `  ${prefix}${dryRun ? 'update' : 'updated'}: ${plan.keysPath} (bound global "${plan.chord}" -> "${HERDR_TOGGLE_ACTION}")`
  }
  if (plan.status === 'already_bound') {
    return `  ${prefix}unchanged: ${plan.keysPath} (already bound: ${plan.section} "${plan.chord}")`
  }
  if (plan.status === 'conflict') {
    return `  ${prefix}skipped: ${plan.keysPath} ("${plan.chord}" is already bound to ${plan.existingAction}; not overwriting)`
  }
  if (plan.status === 'missing') {
    return `  ${prefix}skipped: ${plan.keysPath} (not found; launch Herdr once to initialize default keymap before binding "${plan.chord}")`
  }
  return `  ${prefix}skipped: ${plan.keysPath} (${plan.reason})`
}

function formatHerdrShortcutSummary(plan: HerdrKeysPlan, dryRun: boolean): string {
  if (plan.status === 'add') {
    return dryRun
      ? `${plan.chord} (would bind "${HERDR_TOGGLE_ACTION}" in keys.json)`
      : `${plan.chord} (${HERDR_TOGGLE_ACTION})`
  }
  if (plan.status === 'already_bound') {
    return `${plan.chord} (already bound in ${plan.section})`
  }
  if (plan.status === 'conflict') {
    return `not bound ("${plan.chord}" already bound to ${plan.existingAction})`
  }
  if (plan.status === 'missing') {
    return `not bound (launch Herdr once to create keys.json, then re-run "supersonic setup herdr")`
  }
  return `not bound (${plan.reason})`
}

function collectFilesRecursive(rootDir: string): string[] {
  const results: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) {
      continue
    }
    const entries = readdirSync(current, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        results.push(fullPath)
      }
    }
  }
  return results.toSorted()
}

function planDirectoryCopies(srcDir: string, destDir: string, force: boolean): PlannedCopy[] {
  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
    throw new Error(
      `Bundled plugin assets not found at ${srcDir}. Reinstall @supersonic-hq/cli or run "bun run build:npm" in a source checkout.`,
    )
  }

  const files = collectFilesRecursive(srcDir)
  if (files.length === 0) {
    throw new Error(`Bundled plugin assets directory is empty: ${srcDir}`)
  }

  return files.map((src) => {
    const rel = relative(srcDir, src)
    const dest = join(destDir, rel)
    if (!existsSync(dest)) {
      return { src, dest, action: 'create' }
    }
    const srcBuf = readFileSync(src)
    const destBuf = readFileSync(dest)
    if (srcBuf.equals(destBuf)) {
      return { src, dest, action: 'unchanged' }
    }
    return { src, dest, action: force ? 'overwrite' : 'conflict' }
  })
}

export function defaultSetupCommandRunner(
  bin: string,
  args: readonly string[],
): Promise<ExternalCommandResult> {
  return new Promise((resolveCmd) => {
    execFile(bin, [...args], { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) {
        resolveCmd({ ok: true, exitCode: 0, stdout, stderr })
        return
      }
      const code: unknown = 'code' in err ? err.code : undefined
      if (code === 'ENOENT') {
        resolveCmd({ ok: false, notFound: true, exitCode: 127, stdout, stderr })
        return
      }
      const exitCode = typeof code === 'number' ? code : 1
      resolveCmd({
        ok: false,
        exitCode,
        stdout,
        stderr: stderr || err.message,
      })
    })
  })
}

function formatPlannedActions(plan: readonly PlannedCopy[], dryRun: boolean): string[] {
  const lines: string[] = []
  for (const item of plan) {
    if (item.action === 'create') {
      lines.push(`  ${dryRun ? '[dry-run] create' : 'installed'}: ${item.dest}`)
    } else if (item.action === 'overwrite') {
      lines.push(`  ${dryRun ? '[dry-run] overwrite' : 'overwritten'}: ${item.dest}`)
    } else if (item.action === 'unchanged') {
      lines.push(`  ${dryRun ? '[dry-run] unchanged' : 'unchanged'}: ${item.dest}`)
    }
  }
  return lines
}

function formatRexInitSnippet(luaDestDir: string): string {
  return [
    'Add the following to ~/.config/rex/init.lua (your existing init.lua was not modified):',
    '',
    '  package.path =',
    `    "${luaDestDir}/?.lua;"`,
    `    .. "${luaDestDir}/?/init.lua;"`,
    '    .. package.path',
    '',
    '  local supersonic = require("supersonic")',
    '  supersonic.setup({',
    '    supersonic_bin = "supersonic",',
    '    cockpit_placement = "split",',
    '  })',
  ].join('\n')
}

export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? homedir()
  const configHome = resolveConfigHome(homeDir, env)
  const dataHome = resolveDataHome(homeDir, env)
  const assetsRoot = resolveAssetsDir(options.assetsDir)
  const runCommand = options.runCommand ?? defaultSetupCommandRunner

  const plan: PlannedCopy[] = []
  const checks: Array<{ bin: string; args: readonly string[]; label: string }> = []
  const nextSteps: string[] = []
  let herdrKeysPlan: HerdrKeysPlan | undefined

  if (options.target === 'herdr') {
    const modSrc = join(assetsRoot, 'herdr', 'mods', 'supersonic')
    const templatesSrc = join(assetsRoot, 'herdr', 'templates')
    const herdrAppDir = resolveHerdrAppDir(configHome, env)
    const modDest = join(herdrAppDir, 'mods', 'supersonic')
    const templatesDest = join(configHome, 'herdr-core', 'templates')
    const keysPath = join(herdrAppDir, 'keys.json')
    const toggleChord = defaultHerdrToggleChord(platform)

    plan.push(...planDirectoryCopies(modSrc, modDest, force))
    plan.push(...planDirectoryCopies(templatesSrc, templatesDest, force))
    herdrKeysPlan = planHerdrKeysUpdate(keysPath, toggleChord)

    checks.push(
      { bin: 'herdr-app', args: ['check', modDest], label: `herdr-app check ${modDest}` },
      { bin: 'hc', args: ['templates'], label: 'hc templates' },
    )

    nextSteps.push(
      `Herdr mod directory:       ${modDest}`,
      `Herdr templates directory: ${templatesDest}`,
      `Panel shortcut:            ${formatHerdrShortcutSummary(herdrKeysPlan, dryRun)}`,
      `Command palette:           ${HERDR_TOGGLE_PALETTE_TITLE}`,
      `CLI toggle fallback:       ${HERDR_TOGGLE_CLI_FALLBACK}`,
      'Next steps:',
      '  1. Authenticate once:      supersonic login',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
    )
  } else if (options.target === 'orca') {
    const orcaSrc = join(assetsRoot, 'orca')
    const orcaDest = join(dataHome, 'supersonic', 'plugins', 'orca')

    plan.push(...planDirectoryCopies(orcaSrc, orcaDest, force))

    checks.push(
      {
        bin: 'orca',
        args: ['plugin', 'validate', orcaDest],
        label: `orca plugin validate ${orcaDest}`,
      },
      {
        bin: 'orca',
        args: ['plugin', 'check', orcaDest],
        label: `orca plugin check ${orcaDest}`,
      },
    )

    nextSteps.push(
      `Orca plugin bundle: ${orcaDest}`,
      'Load in Orca:',
      `  - CLI: orca plugin dev load ${orcaDest}`,
      `  - UI:  Settings → Plugins → Development folders… → select ${orcaDest}`,
      'Next steps:',
      '  1. Authenticate once:      supersonic login',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
    )
  } else {
    const rexSrc = join(assetsRoot, 'rex', 'lua')
    const rexDest = join(configHome, 'rex', 'plugins', 'supersonic', 'lua')

    plan.push(...planDirectoryCopies(rexSrc, rexDest, force))

    nextSteps.push(
      `Rex Lua modules: ${rexDest}`,
      '',
      formatRexInitSnippet(rexDest),
      '',
      'Next steps:',
      '  1. Authenticate once:      supersonic login',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
    )
  }

  const conflicts = plan.filter((item) => item.action === 'conflict')
  if (conflicts.length > 0) {
    const conflictLines = conflicts.map((item) => `  - ${item.dest}`).join('\n')
    return {
      exitCode: 1,
      stdout: '',
      stderr:
        [
          `Refusing to overwrite modified file(s) for "${options.target}" without --force:`,
          conflictLines,
          `Re-run with "supersonic setup ${options.target} --force" to overwrite.`,
        ].join('\n') + '\n',
    }
  }

  const outLines: string[] = [
    dryRun
      ? `Dry run: supersonic setup ${options.target}`
      : `Setting up Supersonic plugin for ${options.target}:`,
    ...formatPlannedActions(plan, dryRun),
    ...(herdrKeysPlan ? [formatHerdrKeysAction(herdrKeysPlan, dryRun)] : []),
  ]

  if (dryRun) {
    if (checks.length > 0) {
      outLines.push('Checks (skipped in --dry-run):')
      for (const check of checks) {
        outLines.push(`  - ${check.label}`)
      }
    }
    outLines.push('', ...nextSteps)
    return { exitCode: 0, stdout: `${outLines.join('\n')}\n`, stderr: '' }
  }

  for (const item of plan) {
    if (item.action === 'create' || item.action === 'overwrite') {
      mkdirSync(dirname(item.dest), { recursive: true })
      copyFileSync(item.src, item.dest)
    }
  }

  if (herdrKeysPlan?.status === 'add') {
    writeFileSync(herdrKeysPlan.keysPath, herdrKeysPlan.nextContent, 'utf8')
  }

  const checkFailures: string[] = []
  if (checks.length > 0) {
    outLines.push('Host checks:')
    for (const check of checks) {
      const res = await runCommand(check.bin, check.args)
      if (res.ok) {
        outLines.push(`  - ${check.label}: ok`)
      } else if (res.notFound) {
        outLines.push(`  - ${check.label}: skipped (${check.bin} not found on PATH)`)
      } else {
        const detail = (res.stderr || res.stdout).trim()
        outLines.push(`  - ${check.label}: failed (exit ${String(res.exitCode)})`)
        checkFailures.push(`${check.label} failed: ${detail || `exit ${String(res.exitCode)}`}`)
      }
    }
  }

  outLines.push('', ...nextSteps)

  if (checkFailures.length > 0) {
    return {
      exitCode: 1,
      stdout: `${outLines.join('\n')}\n`,
      stderr: `${checkFailures.join('\n')}\n`,
    }
  }

  return {
    exitCode: 0,
    stdout: `${outLines.join('\n')}\n`,
    stderr: '',
  }
}
