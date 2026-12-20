import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from './cli'
import {
  defaultSetupCommandRunner,
  isSetupTarget,
  resolveAssetsDir,
  runSetup,
  type SetupCommandRunner,
} from './setup'

const tempDirs: string[] = []

function makeTempDir(prefix = 'supersonic-setup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFixtureFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function createFixtureAssets(): string {
  const assetsDir = makeTempDir('supersonic-assets-')
  writeFixtureFile(assetsDir, 'herdr/mods/supersonic/main.js', 'export default function mod() {}\n')
  writeFixtureFile(assetsDir, 'herdr/mods/supersonic/mod.json', '{"name":"supersonic"}\n')
  writeFixtureFile(assetsDir, 'herdr/mods/supersonic/jsconfig.json', '{"compilerOptions":{}}\n')
  writeFixtureFile(assetsDir, 'herdr/templates/supersonic-dev.md', '# dev template\n')
  writeFixtureFile(assetsDir, 'herdr/templates/supersonic-reviewer.md', '# reviewer template\n')

  writeFixtureFile(
    assetsDir,
    'orca/orca-plugin.json',
    '{"manifestVersion":2,"id":"supersonic","main":"worker/main.mjs"}\n',
  )
  writeFixtureFile(
    assetsDir,
    'orca/worker/main.mjs',
    'export { default } from "../dist/worker.mjs"\n',
  )
  writeFixtureFile(
    assetsDir,
    'orca/dist/worker.mjs',
    'export default async function activate() {}\n',
  )
  writeFixtureFile(assetsDir, 'orca/dist/sidebar.js', 'console.log("sidebar")\n')
  writeFixtureFile(assetsDir, 'orca/sidebar.html', '<!doctype html><html></html>\n')
  writeFixtureFile(assetsDir, 'orca/sidebar.css', 'body { margin: 0; }\n')

  writeFixtureFile(assetsDir, 'rex/lua/supersonic.lua', 'return { setup = function() end }\n')
  writeFixtureFile(assetsDir, 'rex/lua/supersonic/osc.lua', 'return {}\n')
  return assetsDir
}

const missingBinRunner: SetupCommandRunner = async () => ({
  ok: false,
  notFound: true,
  exitCode: 127,
  stdout: '',
  stderr: '',
})

const failingHerdrRunner: SetupCommandRunner = async (bin) =>
  bin === 'herdr-app'
    ? { ok: false, exitCode: 1, stdout: '', stderr: 'invalid gpui export' }
    : { ok: true, exitCode: 0, stdout: '', stderr: '' }

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('supersonic setup', () => {
  it('validates supported setup targets and resolves assets directory', () => {
    expect(isSetupTarget('herdr')).toBe(true)
    expect(isSetupTarget('orca')).toBe(true)
    expect(isSetupTarget('rex')).toBe(true)
    expect(isSetupTarget('tmux')).toBe(false)
    expect(isSetupTarget(undefined)).toBe(false)
    expect(resolveAssetsDir('/tmp/custom-assets')).toBe('/tmp/custom-assets')
    expect(resolveAssetsDir()).toContain('assets')
  })

  it('installs Herdr mod and hc templates and runs herdr-app check + hc templates', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const runCommand: SetupCommandRunner = async (bin, args) => {
      calls.push({ bin, args })
      return { ok: true, exitCode: 0, stdout: 'ok\n', stderr: '' }
    }

    const res = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      assetsDir,
      runCommand,
    })

    expect(res.exitCode).toBe(0)
    expect(res.stderr).toBe('')
    const modMain = join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic', 'main.js')
    const devTpl = join(homeDir, '.config', 'herdr-core', 'templates', 'supersonic-dev.md')
    expect(readFileSync(modMain, 'utf8')).toContain('export default function mod')
    expect(readFileSync(devTpl, 'utf8')).toContain('# dev template')
    expect(calls).toEqual([
      {
        bin: 'herdr-app',
        args: ['check', join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic')],
      },
      { bin: 'hc', args: ['templates'] },
    ])
    expect(res.stdout).toContain('herdr-app check')
    expect(res.stdout).toContain('hc templates: ok')
  })

  it('skips missing host binaries cleanly and fails when installed host check fails', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')

    const okRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(okRes.exitCode).toBe(0)
    expect(okRes.stdout).toContain('skipped (herdr-app not found on PATH)')
    expect(okRes.stdout).toContain('skipped (hc not found on PATH)')

    const failRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      assetsDir,
      runCommand: failingHerdrRunner,
    })
    expect(failRes.exitCode).toBe(1)
    expect(failRes.stderr).toContain('invalid gpui export')
  })

  it('extracts pre-built Orca bundle, validates with orca CLI, and prints load instructions', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const runCommand: SetupCommandRunner = async (bin, args) => {
      calls.push({ bin, args })
      return { ok: true, exitCode: 0, stdout: '{"ok":true}\n', stderr: '' }
    }

    const res = await runSetup({
      target: 'orca',
      homeDir,
      env: {},
      assetsDir,
      runCommand,
    })

    expect(res.exitCode).toBe(0)
    const orcaDest = join(homeDir, '.local', 'share', 'supersonic', 'plugins', 'orca')
    expect(existsSync(join(orcaDest, 'orca-plugin.json'))).toBe(true)
    expect(existsSync(join(orcaDest, 'worker', 'main.mjs'))).toBe(true)
    expect(existsSync(join(orcaDest, 'dist', 'worker.mjs'))).toBe(true)
    expect(existsSync(join(orcaDest, 'dist', 'sidebar.js'))).toBe(true)
    expect(existsSync(join(orcaDest, 'sidebar.html'))).toBe(true)
    expect(existsSync(join(orcaDest, 'sidebar.css'))).toBe(true)
    expect(calls).toEqual([
      { bin: 'orca', args: ['plugin', 'validate', orcaDest] },
      { bin: 'orca', args: ['plugin', 'check', orcaDest] },
    ])
    expect(res.stdout).toContain(`orca plugin dev load ${orcaDest}`)
    expect(res.stdout).toContain('Settings → Plugins → Development folders…')
  })

  it('installs Rex Lua modules and prints init.lua snippet without modifying existing init.lua', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const initLuaPath = join(homeDir, '.config', 'rex', 'init.lua')
    mkdirSync(dirname(initLuaPath), { recursive: true })
    writeFileSync(initLuaPath, '-- user custom init.lua\n', 'utf8')

    const res = await runSetup({
      target: 'rex',
      homeDir,
      env: {},
      assetsDir,
    })

    expect(res.exitCode).toBe(0)
    const luaDest = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')
    expect(existsSync(join(luaDest, 'supersonic.lua'))).toBe(true)
    expect(existsSync(join(luaDest, 'supersonic', 'osc.lua'))).toBe(true)
    expect(readFileSync(initLuaPath, 'utf8')).toBe('-- user custom init.lua\n')
    expect(res.stdout).toContain('package.path =')
    expect(res.stdout).toContain('require("supersonic")')
    expect(res.stdout).toContain(luaDest)
  })

  it('supports --dry-run without writing files or executing host commands', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const runCommand = vi.fn<SetupCommandRunner>()

    const res = await runSetup({
      target: 'orca',
      dryRun: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand,
    })

    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('Dry run: supersonic setup orca')
    expect(res.stdout).toContain('[dry-run] create:')
    expect(runCommand).not.toHaveBeenCalled()
    expect(existsSync(join(homeDir, '.local', 'share', 'supersonic', 'plugins', 'orca'))).toBe(
      false,
    )
  })

  it('refuses to overwrite modified files without --force and succeeds with --force', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const rexLuaDir = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')

    const first = await runSetup({ target: 'rex', homeDir, env: {}, assetsDir })
    expect(first.exitCode).toBe(0)

    // Idempotent re-run succeeds when unmodified
    const second = await runSetup({ target: 'rex', homeDir, env: {}, assetsDir })
    expect(second.exitCode).toBe(0)
    expect(second.stdout).toContain('unchanged:')

    // Modify one file and remove another to verify atomic conflict check writes nothing
    const mainLua = join(rexLuaDir, 'supersonic.lua')
    const oscLua = join(rexLuaDir, 'supersonic', 'osc.lua')
    writeFileSync(mainLua, '-- user local edits\n', 'utf8')
    rmSync(oscLua)

    const conflictRes = await runSetup({ target: 'rex', homeDir, env: {}, assetsDir })
    expect(conflictRes.exitCode).toBe(1)
    expect(conflictRes.stderr).toContain('Refusing to overwrite modified file(s)')
    expect(conflictRes.stderr).toContain(mainLua)
    expect(conflictRes.stderr).toContain('--force')
    expect(readFileSync(mainLua, 'utf8')).toBe('-- user local edits\n')
    expect(existsSync(oscLua)).toBe(false)

    // With --force, overwrites modified file and installs missing file
    const forcedRes = await runSetup({ target: 'rex', force: true, homeDir, env: {}, assetsDir })
    expect(forcedRes.exitCode).toBe(0)
    expect(forcedRes.stdout).toContain('overwritten:')
    expect(readFileSync(mainLua, 'utf8')).toBe('return { setup = function() end }\n')
    expect(existsSync(oscLua)).toBe(true)
  })

  it('respects XDG_CONFIG_HOME and XDG_DATA_HOME overrides', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const xdgConfig = join(homeDir, 'custom-config')
    const xdgData = join(homeDir, 'custom-data')

    const rexRes = await runSetup({
      target: 'rex',
      homeDir,
      env: { XDG_CONFIG_HOME: xdgConfig },
      assetsDir,
    })
    expect(rexRes.exitCode).toBe(0)
    expect(
      existsSync(join(xdgConfig, 'rex', 'plugins', 'supersonic', 'lua', 'supersonic.lua')),
    ).toBe(true)

    const orcaRes = await runSetup({
      target: 'orca',
      homeDir,
      env: { XDG_DATA_HOME: xdgData },
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(orcaRes.exitCode).toBe(0)
    expect(existsSync(join(xdgData, 'supersonic', 'plugins', 'orca', 'orca-plugin.json'))).toBe(
      true,
    )
  })

  it('routes setup subcommand, help, and validation errors through runCli', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')

    const helpRes = await runCli(['setup', '--help'])
    expect(helpRes.exitCode).toBe(0)
    expect(helpRes.stdout).toContain('supersonic setup <herdr|orca|rex>')

    const missingRes = await runCli(['setup'])
    expect(missingRes.exitCode).toBe(1)
    expect(missingRes.stderr).toContain('Missing setup target')

    const badTargetRes = await runCli(['setup', 'tmux'])
    expect(badTargetRes.exitCode).toBe(1)
    expect(badTargetRes.stderr).toContain('Unsupported setup target "tmux"')

    const badFlagRes = await runCli(['setup', 'rex', '--unknown'])
    expect(badFlagRes.exitCode).toBe(1)
    expect(badFlagRes.stderr).toContain('Unknown option for setup: --unknown')

    const dryRunRes = await runCli(['setup', 'rex', '--dry-run'], {
      homeDir,
      env: {},
      setupAssetsDir: assetsDir,
    })
    expect(dryRunRes.exitCode).toBe(0)
    expect(dryRunRes.stdout).toContain('Dry run: supersonic setup rex')
  })

  it('handles missing binaries cleanly in defaultSetupCommandRunner', async () => {
    const res = await defaultSetupCommandRunner('supersonic-nonexistent-binary-xyz', ['--version'])
    expect(res.ok).toBe(false)
    expect(res.notFound).toBe(true)
    expect(res.exitCode).toBe(127)
  })
})
