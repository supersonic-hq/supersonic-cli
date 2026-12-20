import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')
const cliDir = join(repoRoot, 'packages', 'cli')

const NpmPackResultSchema = z.array(
  z.object({
    filename: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        size: z.number(),
      }),
    ),
  }),
)

const CliPackageJsonSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
})

const REQUIRED_TARBALL_FILES = [
  'package.json',
  'README.md',
  'LICENSE',
  'dist/index.js',
  'assets/herdr/mods/supersonic/main.js',
  'assets/herdr/mods/supersonic/mod.json',
  'assets/herdr/templates/supersonic-dev.md',
  'assets/herdr/templates/supersonic-reviewer.md',
  'assets/orca/orca-plugin.json',
  'assets/orca/worker/main.mjs',
  'assets/orca/dist/worker.mjs',
  'assets/orca/dist/sidebar.js',
  'assets/orca/sidebar.html',
  'assets/orca/sidebar.css',
  'assets/rex/lua/supersonic.lua',
  'assets/rex/lua/supersonic/osc.lua',
] as const

function runChecked(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): string {
  return execFileSync(bin, [...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function smokeRunBin(
  label: string,
  runnerBin: string,
  cliEntry: string,
  scratchHome: string,
): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratchHome,
    XDG_CONFIG_HOME: join(scratchHome, '.config'),
    XDG_DATA_HOME: join(scratchHome, '.local', 'share'),
    PATH: `${dirname(runnerBin)}:${process.env['PATH'] ?? ''}`,
  }
  const cwd = scratchHome

  const version = runChecked(runnerBin, [cliEntry, '--version'], { cwd, env }).trim()
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`[${label}] Unexpected --version output: "${version}"`)
  }

  // Also verify direct shebang execution (#!/usr/bin/env node) on POSIX
  if (label === 'node' && process.platform !== 'win32') {
    const shebangVersion = runChecked(cliEntry, ['--version'], { cwd, env }).trim()
    if (shebangVersion !== version) {
      throw new Error(
        `[${label}] Direct shebang execution returned "${shebangVersion}", expected "${version}"`,
      )
    }
  }

  const help = runChecked(runnerBin, [cliEntry, '--help'], { cwd, env })
  if (!help.includes('setup') || !help.includes('Usage:')) {
    throw new Error(`[${label}] --help missing expected commands`)
  }

  for (const target of ['herdr', 'orca', 'rex'] as const) {
    const out = runChecked(runnerBin, [cliEntry, 'setup', target, '--dry-run'], { cwd, env })
    if (
      !out.includes(`Dry run: supersonic setup ${target}`) ||
      !out.includes('[dry-run] create:')
    ) {
      throw new Error(`[${label}] setup ${target} --dry-run output unexpected:\n${out}`)
    }
  }

  const status = runChecked(runnerBin, [cliEntry, 'status'], { cwd, env })
  if (!status.includes('MCP Clients:') || !status.includes('Claude Code')) {
    throw new Error(`[${label}] status output unexpected:\n${status}`)
  }

  console.log(`[smoke:npm] ${label} passed (version=${version})`)
}

const workDir = mkdtempSync(join(tmpdir(), 'supersonic-npm-smoke-'))
try {
  // 1. Build the @supersonic-hq/cli bundle + pre-built plugin assets
  execFileSync('bun', ['run', 'build:npm'], { cwd: repoRoot, stdio: 'inherit' })

  // 2. Pack tarball into workDir
  const packOut = runChecked('npm', ['pack', '--pack-destination', workDir, '--json'], {
    cwd: cliDir,
  })
  const parsed = NpmPackResultSchema.parse(JSON.parse(packOut))
  const packInfo = parsed[0]
  if (!packInfo) {
    throw new Error('npm pack --json returned empty array')
  }
  const tgzPath = join(workDir, packInfo.filename)
  if (!existsSync(tgzPath)) {
    throw new Error(`Packed tarball not found at ${tgzPath}`)
  }

  const packedPaths = new Set(packInfo.files.map((entry) => entry.path))
  for (const required of REQUIRED_TARBALL_FILES) {
    if (!packedPaths.has(required)) {
      throw new Error(`Tarball ${packInfo.filename} is missing required file: ${required}`)
    }
  }
  for (const file of packedPaths) {
    if (file.endsWith('.env') || file.includes('credentials.json')) {
      throw new Error(`Tarball contains forbidden secret file: ${file}`)
    }
  }

  const pkg = CliPackageJsonSchema.parse(
    JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8')),
  )
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) {
      throw new Error(`Published package.json still has workspace dependency: ${dep}@${spec}`)
    }
  }
  console.log(
    `[smoke:npm] Tarball ${packInfo.filename} verified (${String(packInfo.files.length)} files)`,
  )

  const realNodeBin = runChecked('node', ['-p', 'process.execPath'], { cwd: repoRoot }).trim()
  const realBunBin = process.execPath

  // 3. Clean Node install + smoke test
  const nodeInstallDir = join(workDir, 'node-install')
  const nodeHome = join(workDir, 'node-home')
  mkdirSync(nodeInstallDir, { recursive: true })
  mkdirSync(nodeHome, { recursive: true })
  runChecked('npm', ['init', '-y'], { cwd: nodeInstallDir })
  runChecked('npm', ['install', '--no-audit', '--no-fund', tgzPath], { cwd: nodeInstallDir })
  const nodeBin = join(nodeInstallDir, 'node_modules', '.bin', 'supersonic')
  smokeRunBin('node', realNodeBin, nodeBin, nodeHome)

  // 4. Clean Bun install + smoke test
  const bunInstallDir = join(workDir, 'bun-install')
  const bunHome = join(workDir, 'bun-home')
  mkdirSync(bunInstallDir, { recursive: true })
  mkdirSync(bunHome, { recursive: true })
  runChecked('bun', ['init', '-y'], { cwd: bunInstallDir })
  runChecked('bun', ['add', tgzPath], { cwd: bunInstallDir })
  const bunBin = join(bunInstallDir, 'node_modules', '.bin', 'supersonic')
  smokeRunBin('bun', realBunBin, bunBin, bunHome)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
