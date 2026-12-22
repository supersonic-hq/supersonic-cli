import { execFile } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

let registeredEmbeddedPluginAssets: Readonly<Record<string, string>> | undefined

export function registerEmbeddedPluginAssets(
  assets: Readonly<Record<string, string>> | undefined,
): void {
  registeredEmbeddedPluginAssets = assets
}

function getEmbeddedPluginAssets(): Readonly<Record<string, string>> | undefined {
  return registeredEmbeddedPluginAssets
}

export type SetupTarget = 'herdr' | 'orca' | 'rex'

export const SETUP_TARGETS: readonly SetupTarget[] = ['herdr', 'orca', 'rex']

export const REX_INIT_START_MARKER = '-- >>> supersonic rex plugin >>>'
export const REX_INIT_END_MARKER = '-- <<< supersonic rex plugin <<<'
export const REX_LUA_RUNTIMES = ['lua5.4', 'lua', 'luajit'] as const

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
  writeInit?: boolean
  load?: boolean
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  assetsDir?: string
  embeddedAssets?: Readonly<Record<string, string>>
  runCommand?: SetupCommandRunner
}

export interface SetupResult {
  exitCode: number
  stdout: string
  stderr: string
}

interface PlannedCopy {
  src?: string
  content?: Buffer
  dest: string
  action: 'create' | 'unchanged' | 'overwrite' | 'conflict'
}

type HostCheck =
  | { kind: 'single'; bin: string; args: readonly string[]; label: string }
  | {
      kind: 'first_available'
      bins: readonly string[]
      args: readonly string[]
      dryRunLabel: string
      formatLabel: (bin: string) => string
      missingLabel: string
    }

type RexInitPlan =
  | { status: 'not_requested'; initLuaPath: string; alreadyConfigured: boolean }
  | { status: 'create'; initLuaPath: string; nextContent: string }
  | { status: 'append'; initLuaPath: string; nextContent: string }
  | { status: 'update'; initLuaPath: string; nextContent: string }
  | { status: 'unchanged'; initLuaPath: string; reason: 'markers' | 'already_configured' }
  | { status: 'conflict'; initLuaPath: string; reason: string; allowForce: boolean }

export const SETUP_HELP_TEXT = `Usage:
  supersonic setup <herdr|orca|rex> [options]

Targets:
  herdr    Install the herdr-app command-palette mod (mod.json) and migrate keys.json
  orca     Extract the pre-built Orca v2 launcher bundle to ~/.local/share/supersonic/plugins/orca
  rex      Install the Rex Lua 5.1 launcher module to ~/.config/rex/plugins/supersonic/lua

Options:
  --dry-run     Preview file changes and checks without modifying disk or running host CLIs
  --force       Overwrite existing modified files (and modified Rex init.lua marker blocks)
  --load        (orca only) Run "orca plugin dev load <dest>" when orca CLI is on PATH and checks pass
  --write-init  (rex only) Safely append or update a marker-delimited block in ~/.config/rex/init.lua
  -h, --help    Show help for setup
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

export const HERDR_OPEN_TUI_PALETTE_TITLE = 'Supersonic: Open TUI'
export const HERDR_LEGACY_TOGGLE_ACTION = 'mod.open:supersonic'
export const HERDR_OPEN_TUI_ACTION = {
  command: 'terminal.open',
  args: {
    argv: ['supersonic', 'tui'],
    place: 'right',
    name: 'Supersonic',
  },
} as const

export const ORCA_STALE_FILES = ['sidebar.html', 'sidebar.css', 'dist/sidebar.js'] as const
export const HERDR_STALE_MOD_FILES = ['main.js', 'jsconfig.json', 'gpui-kit.d.ts'] as const
export const REX_STALE_LUA_FILES = ['supersonic/osc.lua'] as const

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
      status: 'migrate'
      keysPath: string
      section: string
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

function isLegacySupersonicModOpenAction(action: unknown): boolean {
  if (typeof action === 'string') {
    return action.trim() === HERDR_LEGACY_TOGGLE_ACTION
  }
  if (!isPlainRecord(action)) {
    return false
  }
  const command = action['command']
  const args = action['args']
  return command === 'mod.open' && isPlainRecord(args) && args['name'] === 'supersonic'
}

function isSupersonicOpenTuiAction(action: unknown): boolean {
  if (!isPlainRecord(action)) {
    return false
  }
  if (action['command'] !== 'terminal.open') {
    return false
  }
  const args = action['args']
  if (!isPlainRecord(args)) {
    return false
  }
  const argv = args['argv']
  return Array.isArray(argv) && argv[0] === 'supersonic' && argv[1] === 'tui'
}

function formatKeyAction(action: unknown): string {
  return JSON.stringify(action)
}

/**
 * Plan a non-destructive merge or migration of the Supersonic Open TUI shortcut into an
 * existing Herdr `keys.json`. Migrates legacy `mod.open:supersonic` bindings in-place to
 * `terminal.open` (`supersonic tui`). Per Herdr's `AGENTS.md`, `keys.json` is the complete
 * keymap, so a missing file is never created here.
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
      if (isLegacySupersonicModOpenAction(existingAction)) {
        const updatedSection: Record<string, unknown> = {
          ...sectionValue,
          [existingChord]: HERDR_OPEN_TUI_ACTION,
        }
        const updated: Record<string, unknown> = {
          ...parsed,
          [sectionName]: updatedSection,
        }
        return {
          status: 'migrate',
          keysPath,
          section: sectionName,
          chord: existingChord,
          nextContent: `${JSON.stringify(updated, null, 2)}\n`,
        }
      }
    }
  }

  for (const [sectionName, sectionValue] of Object.entries(parsed)) {
    if (!isPlainRecord(sectionValue)) {
      continue
    }
    for (const [existingChord, existingAction] of Object.entries(sectionValue)) {
      if (isSupersonicOpenTuiAction(existingAction)) {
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

  globalSection[chord] = HERDR_OPEN_TUI_ACTION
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
    return `  ${prefix}${dryRun ? 'update' : 'updated'}: ${plan.keysPath} (bound global "${plan.chord}" -> terminal.open supersonic tui)`
  }
  if (plan.status === 'migrate') {
    return `  ${prefix}${dryRun ? 'migrate' : 'migrated'}: ${plan.keysPath} (${plan.section} "${plan.chord}" from "${HERDR_LEGACY_TOGGLE_ACTION}" -> terminal.open supersonic tui)`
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
      ? `${plan.chord} (would bind terminal.open supersonic tui in keys.json)`
      : `${plan.chord} (terminal.open: supersonic tui)`
  }
  if (plan.status === 'migrate') {
    return dryRun
      ? `${plan.chord} (would migrate legacy ${HERDR_LEGACY_TOGGLE_ACTION} -> terminal.open supersonic tui)`
      : `${plan.chord} (migrated from ${HERDR_LEGACY_TOGGLE_ACTION} -> terminal.open: supersonic tui)`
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

function planStalePrunes(baseDir: string, relativePaths: readonly string[]): string[] {
  const stale: string[] = []
  for (const rel of relativePaths) {
    const absPath = join(baseDir, rel)
    if (existsSync(absPath)) {
      stale.push(absPath)
    }
  }
  return stale
}

function formatPruneActions(prunes: readonly string[], dryRun: boolean): string[] {
  return prunes.map((filePath) => `  ${dryRun ? '[dry-run] prune' : 'pruned'}: ${filePath}`)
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

function planEmbeddedCopies(
  assetsSubdir: string,
  destDir: string,
  force: boolean,
  embeddedAssets: Readonly<Record<string, string>>,
): PlannedCopy[] {
  const prefix = `${assetsSubdir.replace(/\/+$/, '')}/`
  const matched = Object.entries(embeddedAssets)
    .filter(([key]) => key.startsWith(prefix))
    .toSorted(([a], [b]) => a.localeCompare(b))

  if (matched.length === 0) {
    throw new Error(`Embedded plugin assets not found for prefix "${assetsSubdir}".`)
  }

  return matched.map(([key, text]) => {
    const rel = key.slice(prefix.length)
    const dest = join(destDir, rel)
    const content = Buffer.from(text, 'utf8')
    if (!existsSync(dest)) {
      return { content, dest, action: 'create' }
    }
    const destBuf = readFileSync(dest)
    if (content.equals(destBuf)) {
      return { content, dest, action: 'unchanged' }
    }
    return { content, dest, action: force ? 'overwrite' : 'conflict' }
  })
}

function planDirectoryCopies(
  srcDir: string,
  destDir: string,
  force: boolean,
  embeddedFallback?: {
    assetsSubdir: string
    embeddedAssets: Readonly<Record<string, string>>
  },
): PlannedCopy[] {
  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
    if (embeddedFallback) {
      return planEmbeddedCopies(
        embeddedFallback.assetsSubdir,
        destDir,
        force,
        embeddedFallback.embeddedAssets,
      )
    }
    throw new Error(
      `Bundled plugin assets not found at ${srcDir}. Reinstall @supersonic-hq/cli or rebuild with "bun run build:cli" / "bun run build:npm" in a source checkout.`,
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

function resolveRexInitPath(configHome: string, env: NodeJS.ProcessEnv): string {
  const rexConfig = env['REX_CONFIG']?.trim()
  return rexConfig ? resolve(rexConfig) : join(configHome, 'rex', 'init.lua')
}

function escapeLuaDoubleQuoted(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

export function formatRexInitBlock(luaDestDir: string): string {
  const escaped = escapeLuaDoubleQuoted(luaDestDir)
  return [
    REX_INIT_START_MARKER,
    'package.path =',
    `  "${escaped}/?.lua;"`,
    `  .. "${escaped}/?/init.lua;"`,
    '  .. package.path',
    '',
    'local supersonic = require("supersonic")',
    'supersonic.setup({',
    '  supersonic_bin = "supersonic",',
    '})',
    REX_INIT_END_MARKER,
  ].join('\n')
}

function hasUncommentedSupersonicRequire(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const codeOnly = rawLine.replace(/--.*$/, '')
    if (/\brequire\s*(?:\(\s*["']supersonic["']\s*\)|["']supersonic["'])/.test(codeOnly)) {
      return true
    }
  }
  return false
}

function planRexInitUpdate(
  initLuaPath: string,
  luaDestDir: string,
  writeInit: boolean,
  force: boolean,
): RexInitPlan {
  const exists = existsSync(initLuaPath)
  const existing = exists ? readFileSync(initLuaPath, 'utf8') : ''
  const block = formatRexInitBlock(luaDestDir)

  const startIdx = existing.indexOf(REX_INIT_START_MARKER)
  const endIdx = existing.indexOf(REX_INIT_END_MARKER)
  const hasMarkers = startIdx !== -1 && endIdx !== -1 && startIdx < endIdx
  const hasMalformedMarkers = (startIdx !== -1 || endIdx !== -1) && !hasMarkers
  const alreadyRequires = hasMarkers || hasUncommentedSupersonicRequire(existing)

  if (!writeInit) {
    return {
      status: 'not_requested',
      initLuaPath,
      alreadyConfigured: alreadyRequires,
    }
  }

  if (hasMalformedMarkers) {
    return {
      status: 'conflict',
      initLuaPath,
      reason: `Unmatched Supersonic marker found in ${initLuaPath}. Fix the markers manually before re-running --write-init.`,
      allowForce: false,
    }
  }

  if (!exists) {
    return {
      status: 'create',
      initLuaPath,
      nextContent: `${block}\n`,
    }
  }

  if (hasMarkers) {
    const blockEnd = endIdx + REX_INIT_END_MARKER.length
    const existingBlock = existing.slice(startIdx, blockEnd)
    if (existingBlock === block) {
      return { status: 'unchanged', initLuaPath, reason: 'markers' }
    }
    if (!force) {
      return {
        status: 'conflict',
        initLuaPath,
        reason: `Modified Supersonic marker block in ${initLuaPath}`,
        allowForce: true,
      }
    }
    const nextContent = `${existing.slice(0, startIdx)}${block}${existing.slice(blockEnd)}`
    return {
      status: 'update',
      initLuaPath,
      nextContent: nextContent.endsWith('\n') ? nextContent : `${nextContent}\n`,
    }
  }

  if (alreadyRequires) {
    return { status: 'unchanged', initLuaPath, reason: 'already_configured' }
  }

  const separator =
    existing.length === 0
      ? ''
      : existing.endsWith('\n\n')
        ? ''
        : existing.endsWith('\n')
          ? '\n'
          : '\n\n'
  return {
    status: 'append',
    initLuaPath,
    nextContent: `${existing}${separator}${block}\n`,
  }
}

function formatRexInitAction(plan: RexInitPlan, dryRun: boolean): string | undefined {
  const prefix = dryRun ? '[dry-run] ' : ''
  if (plan.status === 'create') {
    return `  ${prefix}${dryRun ? 'create' : 'created'}: ${plan.initLuaPath} (wrote marker-delimited Supersonic plugin block)`
  }
  if (plan.status === 'append') {
    return `  ${prefix}${dryRun ? 'append' : 'updated'}: ${plan.initLuaPath} (appended marker-delimited Supersonic plugin block)`
  }
  if (plan.status === 'update') {
    return `  ${prefix}${dryRun ? 'update' : 'updated'}: ${plan.initLuaPath} (updated marker-delimited Supersonic plugin block)`
  }
  if (plan.status === 'unchanged') {
    const detail =
      plan.reason === 'markers'
        ? 'marker-delimited Supersonic block already up to date'
        : 'already requires "supersonic"; not modified'
    return `  ${prefix}unchanged: ${plan.initLuaPath} (${detail})`
  }
  return undefined
}

function buildRexLuaLoadCheckScript(luaDestDir: string): string {
  const escaped = escapeLuaDoubleQuoted(luaDestDir)
  return `package.path="${escaped}/?.lua;${escaped}/?/init.lua;"..package.path; local m=require("supersonic"); assert(type(m)=="table" and type(m.setup)=="function", "invalid supersonic Lua module")`
}

function formatRexInitSnippet(luaDestDir: string, initLuaPath: string): string {
  const escaped = escapeLuaDoubleQuoted(luaDestDir)
  return [
    `Add the following to ${initLuaPath} (your existing init.lua was not modified):`,
    '',
    '  package.path =',
    `    "${escaped}/?.lua;"`,
    `    .. "${escaped}/?/init.lua;"`,
    '    .. package.path',
    '',
    '  local supersonic = require("supersonic")',
    '  supersonic.setup({',
    '    supersonic_bin = "supersonic",',
    '  })',
    '',
    'Or run "supersonic setup rex --write-init" to safely append a marker-delimited block.',
  ].join('\n')
}

function formatRexKeybindingsSummary(): string[] {
  return [
    'Default Rex keybindings (customize or set to false in supersonic.setup):',
    '  ctrl+alt+s  supersonic_tui        Open Supersonic TUI (split, refocuses existing)',
    '  ctrl+alt+o  supersonic_tui_layer  Open Supersonic TUI in a floating layer',
    '  ctrl+alt+w  supersonic_open_web   Open active workspace in Supersonic web app',
  ]
}

export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const writeInit = options.writeInit === true
  const load = options.load === true
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? homedir()
  const configHome = resolveConfigHome(homeDir, env)
  const dataHome = resolveDataHome(homeDir, env)
  const assetsRoot = resolveAssetsDir(options.assetsDir)
  const embeddedAssets = options.assetsDir
    ? undefined
    : (options.embeddedAssets ?? getEmbeddedPluginAssets())
  const runCommand = options.runCommand ?? defaultSetupCommandRunner

  if (load && options.target !== 'orca') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Option "--load" is only supported for "supersonic setup orca".\n${SETUP_HELP_TEXT}`,
    }
  }

  const plan: PlannedCopy[] = []
  const prunes: string[] = []
  const emptyDirsToPrune: string[] = []
  const checks: HostCheck[] = []
  const nextSteps: string[] = []
  let herdrKeysPlan: HerdrKeysPlan | undefined
  let rexInitPlan: RexInitPlan | undefined
  let orcaLoadDest: string | undefined

  if (options.target === 'herdr') {
    const modSrc = join(assetsRoot, 'herdr', 'mods', 'supersonic')
    const herdrAppDir = resolveHerdrAppDir(configHome, env)
    const modDest = join(herdrAppDir, 'mods', 'supersonic')
    const keysPath = join(herdrAppDir, 'keys.json')
    const toggleChord = defaultHerdrToggleChord(platform)

    plan.push(
      ...planDirectoryCopies(
        modSrc,
        modDest,
        force,
        embeddedAssets ? { assetsSubdir: 'herdr/mods/supersonic', embeddedAssets } : undefined,
      ),
    )
    prunes.push(...planStalePrunes(modDest, HERDR_STALE_MOD_FILES))
    herdrKeysPlan = planHerdrKeysUpdate(keysPath, toggleChord)

    checks.push({
      kind: 'single',
      bin: 'herdr-app',
      args: ['--version'],
      label: 'herdr-app --version',
    })

    nextSteps.push(
      `Herdr mod directory:       ${modDest}`,
      `Open TUI shortcut:         ${formatHerdrShortcutSummary(herdrKeysPlan, dryRun)}`,
      `Command palette:           ${HERDR_OPEN_TUI_PALETTE_TITLE}`,
      'Next steps:',
      '  1. Authenticate once:      supersonic login',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
    )
  } else if (options.target === 'orca') {
    const orcaSrc = join(assetsRoot, 'orca')
    const orcaDest = join(dataHome, 'supersonic', 'plugins', 'orca')
    orcaLoadDest = orcaDest

    plan.push(
      ...planDirectoryCopies(
        orcaSrc,
        orcaDest,
        force,
        embeddedAssets ? { assetsSubdir: 'orca', embeddedAssets } : undefined,
      ),
    )
    prunes.push(...planStalePrunes(orcaDest, ORCA_STALE_FILES))

    checks.push(
      {
        kind: 'single',
        bin: 'orca',
        args: ['plugin', 'validate', orcaDest],
        label: `orca plugin validate ${orcaDest}`,
      },
      {
        kind: 'single',
        bin: 'orca',
        args: ['plugin', 'check', orcaDest],
        label: `orca plugin check ${orcaDest}`,
      },
    )

    nextSteps.push(
      `Orca plugin bundle: ${orcaDest}`,
      'Load in Orca:',
      `  - CLI: orca plugin dev load ${orcaDest} (or re-run "supersonic setup orca --load")`,
      `  - UI:  Settings → Plugins → Development folders… → select ${orcaDest}`,
      'Commands:',
      '  - Supersonic: Open TUI     (refocuses or opens a Supersonic terminal running "supersonic tui")',
      '  - Supersonic: Open Web App (opens project/board via "orca open-url")',
      'Next steps:',
      '  1. Authenticate once:      supersonic login (or "supersonic login --device" over SSH)',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
    )
  } else {
    const rexSrc = join(assetsRoot, 'rex', 'lua')
    const rexDest = join(configHome, 'rex', 'plugins', 'supersonic', 'lua')
    const initLuaPath = resolveRexInitPath(configHome, env)

    plan.push(
      ...planDirectoryCopies(
        rexSrc,
        rexDest,
        force,
        embeddedAssets ? { assetsSubdir: 'rex/lua', embeddedAssets } : undefined,
      ),
    )
    prunes.push(...planStalePrunes(rexDest, REX_STALE_LUA_FILES))
    emptyDirsToPrune.push(join(rexDest, 'supersonic'))
    rexInitPlan = planRexInitUpdate(initLuaPath, rexDest, writeInit, force)

    checks.push({
      kind: 'single',
      bin: 'rex',
      args: ['version'],
      label: 'rex version',
    })

    const hasInitAfterWrite =
      existsSync(initLuaPath) ||
      rexInitPlan.status === 'create' ||
      rexInitPlan.status === 'append' ||
      rexInitPlan.status === 'update'
    if (hasInitAfterWrite) {
      checks.push({
        kind: 'single',
        bin: 'rex',
        args: ['config', 'check', initLuaPath],
        label: `rex config check ${initLuaPath}`,
      })
    }

    checks.push({
      kind: 'first_available',
      bins: REX_LUA_RUNTIMES,
      args: ['-e', buildRexLuaLoadCheckScript(rexDest)],
      dryRunLabel: `lua module load check (${REX_LUA_RUNTIMES.join('/')})`,
      formatLabel: (bin) => `${bin} require("supersonic")`,
      missingLabel: `lua module load check: skipped (${REX_LUA_RUNTIMES.join('/')} not found on PATH)`,
    })

    nextSteps.push(`Rex Lua modules: ${rexDest}`)
    if (rexInitPlan.status === 'not_requested') {
      if (rexInitPlan.alreadyConfigured) {
        nextSteps.push(`Rex init.lua:    ${initLuaPath} (already loads "supersonic"; not modified)`)
      } else {
        nextSteps.push('', formatRexInitSnippet(rexDest, initLuaPath))
      }
    } else if (rexInitPlan.status === 'create' || rexInitPlan.status === 'append') {
      nextSteps.push(
        `Rex init.lua:    ${initLuaPath} (${dryRun ? 'would write' : 'wired'} marker-delimited block)`,
      )
    } else if (rexInitPlan.status === 'update') {
      nextSteps.push(
        `Rex init.lua:    ${initLuaPath} (${dryRun ? 'would update' : 'updated'} marker-delimited block)`,
      )
    } else if (rexInitPlan.status === 'unchanged') {
      nextSteps.push(`Rex init.lua:    ${initLuaPath} (already configured; not modified)`)
    }

    nextSteps.push(
      '',
      ...formatRexKeybindingsSummary(),
      '',
      'Next steps:',
      '  1. Authenticate once:      supersonic login (use "supersonic login --device" over SSH / remote rex-server)',
      '  2. Install agent skills:   npx skills add supersonic-hq/supersonic-agent-skills',
      '  3. Manage boards & gates:  https://gosupersonic.sh',
    )
  }

  const conflicts = plan.filter((item) => item.action === 'conflict')
  const rexInitConflict = rexInitPlan?.status === 'conflict' ? rexInitPlan : undefined
  if (conflicts.length > 0 || rexInitConflict) {
    const conflictEntries = conflicts.map((item) => `  - ${item.dest}`)
    if (rexInitConflict) {
      conflictEntries.push(`  - ${rexInitConflict.initLuaPath} (${rexInitConflict.reason})`)
    }
    const forceHint =
      conflicts.length > 0 || rexInitConflict?.allowForce
        ? `Re-run with "supersonic setup ${options.target}${writeInit ? ' --write-init' : ''} --force" to overwrite.`
        : 'Resolve the conflict manually and re-run setup.'
    return {
      exitCode: 1,
      stdout: '',
      stderr:
        [
          `Refusing to overwrite modified file(s) for "${options.target}" without --force:`,
          ...conflictEntries,
          forceHint,
        ].join('\n') + '\n',
    }
  }

  const rexInitActionLine = rexInitPlan ? formatRexInitAction(rexInitPlan, dryRun) : undefined
  const outLines: string[] = [
    dryRun
      ? `Dry run: supersonic setup ${options.target}`
      : `Setting up Supersonic plugin for ${options.target}:`,
    ...formatPlannedActions(plan, dryRun),
    ...formatPruneActions(prunes, dryRun),
    ...(herdrKeysPlan ? [formatHerdrKeysAction(herdrKeysPlan, dryRun)] : []),
    ...(rexInitActionLine ? [rexInitActionLine] : []),
  ]

  if (dryRun) {
    if (checks.length > 0) {
      outLines.push('Checks (skipped in --dry-run):')
      for (const check of checks) {
        outLines.push(`  - ${check.kind === 'single' ? check.label : check.dryRunLabel}`)
      }
    }
    if (load && orcaLoadDest) {
      outLines.push('Load (skipped in --dry-run):')
      outLines.push(`  - orca plugin dev load ${orcaLoadDest}`)
    }
    outLines.push('', ...nextSteps)
    return { exitCode: 0, stdout: `${outLines.join('\n')}\n`, stderr: '' }
  }

  for (const item of plan) {
    if (item.action === 'create' || item.action === 'overwrite') {
      mkdirSync(dirname(item.dest), { recursive: true })
      if (item.content !== undefined) {
        writeFileSync(item.dest, item.content)
      } else if (item.src !== undefined) {
        copyFileSync(item.src, item.dest)
      }
    }
  }

  for (const stalePath of prunes) {
    rmSync(stalePath, { force: true })
  }

  for (const dirPath of emptyDirsToPrune) {
    if (existsSync(dirPath)) {
      try {
        if (readdirSync(dirPath).length === 0) {
          rmdirSync(dirPath)
        }
      } catch {
        // Leave non-empty or inaccessible directories untouched.
      }
    }
  }

  if (herdrKeysPlan?.status === 'add' || herdrKeysPlan?.status === 'migrate') {
    writeFileSync(herdrKeysPlan.keysPath, herdrKeysPlan.nextContent, 'utf8')
  }

  if (
    rexInitPlan &&
    (rexInitPlan.status === 'create' ||
      rexInitPlan.status === 'append' ||
      rexInitPlan.status === 'update')
  ) {
    mkdirSync(dirname(rexInitPlan.initLuaPath), { recursive: true })
    writeFileSync(rexInitPlan.initLuaPath, rexInitPlan.nextContent, 'utf8')
  }

  const checkFailures: string[] = []
  let orcaCliMissing = false
  if (checks.length > 0) {
    outLines.push('Host checks:')
    for (const check of checks) {
      if (check.kind === 'single') {
        const res = await runCommand(check.bin, check.args)
        if (res.ok) {
          outLines.push(`  - ${check.label}: ok`)
        } else if (res.notFound) {
          if (check.bin === 'orca') {
            orcaCliMissing = true
          }
          outLines.push(`  - ${check.label}: skipped (${check.bin} not found on PATH)`)
        } else {
          const detail = (res.stderr || res.stdout).trim()
          outLines.push(`  - ${check.label}: failed (exit ${String(res.exitCode)})`)
          checkFailures.push(`${check.label} failed: ${detail || `exit ${String(res.exitCode)}`}`)
        }
      } else {
        let matched = false
        for (const bin of check.bins) {
          const res = await runCommand(bin, check.args)
          if (res.notFound) {
            continue
          }
          matched = true
          const label = check.formatLabel(bin)
          if (res.ok) {
            outLines.push(`  - ${label}: ok`)
          } else {
            const detail = (res.stderr || res.stdout).trim()
            outLines.push(`  - ${label}: failed (exit ${String(res.exitCode)})`)
            checkFailures.push(`${label} failed: ${detail || `exit ${String(res.exitCode)}`}`)
          }
          break
        }
        if (!matched) {
          outLines.push(`  - ${check.missingLabel}`)
        }
      }
    }
  }

  if (load && orcaLoadDest) {
    const loadLabel = `orca plugin dev load ${orcaLoadDest}`
    if (checkFailures.length > 0) {
      outLines.push(`  - ${loadLabel}: skipped (host checks failed)`)
    } else if (orcaCliMissing) {
      outLines.push(`  - ${loadLabel}: skipped (orca not found on PATH)`)
    } else {
      const res = await runCommand('orca', ['plugin', 'dev', 'load', orcaLoadDest])
      const combinedDetail = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
      if (res.ok) {
        outLines.push(`  - ${loadLabel}: ok`)
      } else if (res.notFound) {
        outLines.push(`  - ${loadLabel}: skipped (orca not found on PATH)`)
      } else if (res.exitCode === 3 || /approval_required|--approve/i.test(combinedDetail)) {
        outLines.push(
          `  - ${loadLabel}: approval required (review capabilities and approve explicitly via Orca CLI or Orca Settings → Plugins)`,
        )
        if (combinedDetail) {
          for (const line of combinedDetail.split('\n')) {
            outLines.push(`      ${line}`)
          }
        }
      } else {
        const detail = (res.stderr || res.stdout).trim()
        outLines.push(`  - ${loadLabel}: failed (exit ${String(res.exitCode)})`)
        checkFailures.push(`${loadLabel} failed: ${detail || `exit ${String(res.exitCode)}`}`)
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
