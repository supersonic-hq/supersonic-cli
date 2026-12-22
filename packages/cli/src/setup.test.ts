import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runCli } from './cli'
import {
  defaultHerdrToggleChord,
  defaultSetupCommandRunner,
  formatRexInitBlock,
  HERDR_LEGACY_TOGGLE_ACTION,
  HERDR_OPEN_TUI_ACTION,
  HERDR_OPEN_TUI_PALETTE_TITLE,
  REX_INIT_END_MARKER,
  REX_INIT_START_MARKER,
  isSetupTarget,
  registerEmbeddedPluginAssets,
  resolveAssetsDir,
  runSetup,
  type SetupCommandRunner,
} from './setup'

const tempDirs: string[] = []

const KeysJsonSchema = z.object({
  global: z.record(z.string(), z.unknown()).optional(),
  terminal: z.record(z.string(), z.unknown()).optional(),
  'layout:main': z.record(z.string(), z.unknown()).optional(),
})

function readKeysJson(keysPath: string): z.infer<typeof KeysJsonSchema> {
  return KeysJsonSchema.parse(JSON.parse(readFileSync(keysPath, 'utf8')))
}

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
  writeFixtureFile(
    assetsDir,
    'herdr/mods/supersonic/mod.json',
    '{"place":"none","title":"Supersonic","palette":[]}\n',
  )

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
  writeFixtureFile(assetsDir, 'orca/README.md', '# Supersonic Orca Plugin\n')

  writeFixtureFile(assetsDir, 'rex/lua/supersonic.lua', 'return { setup = function() end }\n')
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

const failingLuaRunner: SetupCommandRunner = async (bin) => {
  if (bin === 'lua5.4') {
    return { ok: false, exitCode: 1, stdout: '', stderr: 'syntax error near unexpected symbol' }
  }
  return { ok: false, notFound: true, exitCode: 127, stdout: '', stderr: '' }
}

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

  it('installs Herdr pure mod.json launcher and runs herdr-app --version', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const runCommand: SetupCommandRunner = async (bin, args) => {
      calls.push({ bin, args })
      return { ok: true, exitCode: 0, stdout: 'herdr-app 0.1.21\n', stderr: '' }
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
    const modJson = join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic', 'mod.json')
    expect(readFileSync(modJson, 'utf8')).toContain('"place":"none"')
    expect(existsSync(join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic', 'main.js'))).toBe(
      false,
    )
    expect(existsSync(join(homeDir, '.config', 'herdr-core', 'templates'))).toBe(false)
    expect(calls).toEqual([{ bin: 'herdr-app', args: ['--version'] }])
    expect(res.stdout).toContain('herdr-app --version: ok')
    expect(res.stdout).toContain(HERDR_OPEN_TUI_PALETTE_TITLE)
    expect(existsSync(join(homeDir, '.config', 'herdr-app', 'keys.json'))).toBe(false)
    expect(res.stdout).toContain('launch Herdr once')
  })

  it('merges the default Herdr Open TUI keybinding on macOS and Linux into existing keys.json', async () => {
    expect(defaultHerdrToggleChord('darwin')).toBe('cmd-shift-s')
    expect(defaultHerdrToggleChord('linux')).toBe('ctrl-shift-s')

    const assetsDir = createFixtureAssets()

    // macOS: cmd-shift-s
    const macHome = makeTempDir('supersonic-home-mac-')
    const macKeysPath = join(macHome, '.config', 'herdr-app', 'keys.json')
    writeFixtureFile(
      macHome,
      '.config/herdr-app/keys.json',
      JSON.stringify(
        {
          global: { 'cmd-p': 'mod.open:picker', 'cmd-shift-p': 'app.palette' },
          terminal: { 'cmd-c': 'terminal.copy' },
        },
        null,
        2,
      ) + '\n',
    )

    const macRes = await runSetup({
      target: 'herdr',
      homeDir: macHome,
      env: {},
      platform: 'darwin',
      assetsDir,
      runCommand: missingBinRunner,
    })

    expect(macRes.exitCode).toBe(0)
    expect(macRes.stdout).toContain('bound global "cmd-shift-s" -> terminal.open supersonic tui')
    expect(macRes.stdout).toContain(HERDR_OPEN_TUI_PALETTE_TITLE)
    const macKeys = readKeysJson(macKeysPath)
    expect(macKeys.global?.['cmd-shift-s']).toEqual(HERDR_OPEN_TUI_ACTION)
    expect(macKeys.global?.['cmd-p']).toBe('mod.open:picker')
    expect(macKeys.terminal?.['cmd-c']).toBe('terminal.copy')

    // Linux: ctrl-shift-s
    const linuxHome = makeTempDir('supersonic-home-linux-')
    const linuxKeysPath = join(linuxHome, '.config', 'herdr-app', 'keys.json')
    writeFixtureFile(
      linuxHome,
      '.config/herdr-app/keys.json',
      JSON.stringify({ global: { 'ctrl-shift-p': 'app.palette' } }, null, 2) + '\n',
    )

    const linuxRes = await runSetup({
      target: 'herdr',
      homeDir: linuxHome,
      env: {},
      platform: 'linux',
      assetsDir,
      runCommand: missingBinRunner,
    })

    expect(linuxRes.exitCode).toBe(0)
    expect(linuxRes.stdout).toContain('bound global "ctrl-shift-s" -> terminal.open supersonic tui')
    const linuxKeys = readKeysJson(linuxKeysPath)
    expect(linuxKeys.global?.['ctrl-shift-s']).toEqual(HERDR_OPEN_TUI_ACTION)
    expect(linuxKeys.global?.['ctrl-shift-p']).toBe('app.palette')
  })

  it('migrates legacy mod.open:supersonic bindings (string or object) to terminal.open and is idempotent afterwards', async () => {
    const assetsDir = createFixtureAssets()

    // String shorthand on a custom chord -> migrated to HERDR_OPEN_TUI_ACTION
    const homeString = makeTempDir('supersonic-home-migrate-str-')
    const strKeysPath = join(homeString, '.config', 'herdr-app', 'keys.json')
    writeFixtureFile(
      homeString,
      '.config/herdr-app/keys.json',
      JSON.stringify(
        { global: { 'cmd-alt-s': HERDR_LEGACY_TOGGLE_ACTION, 'cmd-shift-p': 'app.palette' } },
        null,
        2,
      ) + '\n',
    )

    const strRes = await runSetup({
      target: 'herdr',
      homeDir: homeString,
      env: {},
      platform: 'darwin',
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(strRes.exitCode).toBe(0)
    expect(strRes.stdout).toContain('migrated:')
    expect(strRes.stdout).toContain(HERDR_LEGACY_TOGGLE_ACTION)
    const migratedStrKeys = readKeysJson(strKeysPath)
    expect(migratedStrKeys.global?.['cmd-alt-s']).toEqual(HERDR_OPEN_TUI_ACTION)

    // Re-running is idempotent (already bound)
    const rerunRes = await runSetup({
      target: 'herdr',
      homeDir: homeString,
      env: {},
      platform: 'darwin',
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(rerunRes.exitCode).toBe(0)
    expect(rerunRes.stdout).toContain('already bound: global "cmd-alt-s"')

    // Object command/args form in a layout section -> migrated in-place
    const homeObj = makeTempDir('supersonic-home-migrate-obj-')
    const objKeysPath = join(homeObj, '.config', 'herdr-app', 'keys.json')
    writeFixtureFile(
      homeObj,
      '.config/herdr-app/keys.json',
      JSON.stringify(
        {
          global: { 'ctrl-shift-p': 'app.palette' },
          'layout:main': {
            'ctrl-alt-s': { command: 'mod.open', args: { name: 'supersonic' } },
          },
        },
        null,
        2,
      ) + '\n',
    )

    const objRes = await runSetup({
      target: 'herdr',
      homeDir: homeObj,
      env: {},
      platform: 'linux',
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(objRes.exitCode).toBe(0)
    expect(objRes.stdout).toContain('migrated:')
    const migratedObjKeys = readKeysJson(objKeysPath)
    expect(migratedObjKeys['layout:main']?.['ctrl-alt-s']).toEqual(HERDR_OPEN_TUI_ACTION)
  })

  it('never overwrites a conflicting user shortcut in keys.json, even with --force', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-conflict-')
    const keysPath = join(homeDir, '.config', 'herdr-app', 'keys.json')
    const original =
      JSON.stringify(
        { global: { 'cmd-shift-s': 'layout.toggle:sidebar', 'cmd-shift-p': 'app.palette' } },
        null,
        2,
      ) + '\n'
    writeFixtureFile(homeDir, '.config/herdr-app/keys.json', original)

    const res = await runSetup({
      target: 'herdr',
      force: true,
      homeDir,
      env: {},
      platform: 'darwin',
      assetsDir,
      runCommand: missingBinRunner,
    })

    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('"cmd-shift-s" is already bound to "layout.toggle:sidebar"')
    expect(res.stdout).toContain('not overwriting')
    expect(res.stdout).toContain(HERDR_OPEN_TUI_PALETTE_TITLE)
    expect(readFileSync(keysPath, 'utf8')).toBe(original)
  })

  it('previews Herdr keys.json update in --dry-run without modifying disk and handles malformed JSON safely', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-dryrun-')
    const keysPath = join(homeDir, '.config', 'herdr-app', 'keys.json')
    const original = JSON.stringify({ global: { 'cmd-p': 'mod.open:picker' } }, null, 2) + '\n'
    writeFixtureFile(homeDir, '.config/herdr-app/keys.json', original)

    const runCommand = vi.fn<SetupCommandRunner>()
    const dryRes = await runSetup({
      target: 'herdr',
      dryRun: true,
      homeDir,
      env: {},
      platform: 'darwin',
      assetsDir,
      runCommand,
    })

    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.stdout).toContain('[dry-run] update:')
    expect(dryRes.stdout).toContain('would bind terminal.open supersonic tui in keys.json')
    expect(readFileSync(keysPath, 'utf8')).toBe(original)
    expect(runCommand).not.toHaveBeenCalled()

    // Malformed keys.json must be left untouched with a clear skipped notice
    const badHome = makeTempDir('supersonic-home-bad-keys-')
    const badKeysPath = join(badHome, '.config', 'herdr-app', 'keys.json')
    writeFixtureFile(badHome, '.config/herdr-app/keys.json', '{not valid json')

    const badRes = await runSetup({
      target: 'herdr',
      homeDir: badHome,
      env: {},
      platform: 'linux',
      assetsDir,
      runCommand: missingBinRunner,
    })

    expect(badRes.exitCode).toBe(0)
    expect(badRes.stdout).toContain('could not parse existing keys.json')
    expect(readFileSync(badKeysPath, 'utf8')).toBe('{not valid json')
  })

  it('respects HERDR_APP_HOME when installing the Herdr mod and updating keys.json', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-env-')
    const customHerdrHome = join(homeDir, 'custom-herdr')
    const customKeysPath = join(customHerdrHome, 'keys.json')
    writeFixtureFile(
      customHerdrHome,
      'keys.json',
      JSON.stringify({ terminal: { 'cmd-c': 'terminal.copy' } }, null, 2) + '\n',
    )

    const res = await runSetup({
      target: 'herdr',
      homeDir,
      env: { HERDR_APP_HOME: customHerdrHome },
      platform: 'darwin',
      assetsDir,
      runCommand: missingBinRunner,
    })

    expect(res.exitCode).toBe(0)
    expect(existsSync(join(customHerdrHome, 'mods', 'supersonic', 'mod.json'))).toBe(true)
    const updatedKeys = readKeysJson(customKeysPath)
    expect(updatedKeys.global?.['cmd-shift-s']).toEqual(HERDR_OPEN_TUI_ACTION)
  })

  it('prunes legacy stale files on upgrade for Orca, Herdr, and Rex (and previews in --dry-run)', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-prune-')

    // Seed legacy files across all three hosts
    const orcaDest = join(homeDir, '.local', 'share', 'supersonic', 'plugins', 'orca')
    writeFixtureFile(orcaDest, 'sidebar.html', '<html>legacy</html>')
    writeFixtureFile(orcaDest, 'sidebar.css', 'body {}')
    writeFixtureFile(orcaDest, 'dist/sidebar.js', 'console.log("old")')

    const herdrDest = join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic')
    writeFixtureFile(herdrDest, 'main.js', 'export default class Old {}')
    writeFixtureFile(herdrDest, 'jsconfig.json', '{}')
    writeFixtureFile(herdrDest, 'gpui-kit.d.ts', 'declare module "gpui-kit" {}')

    const rexDest = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')
    writeFixtureFile(rexDest, 'supersonic/osc.lua', 'return {}')

    // Dry-run reports prunes without deleting files
    const orcaDry = await runSetup({
      target: 'orca',
      dryRun: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(orcaDry.exitCode).toBe(0)
    expect(orcaDry.stdout).toContain('[dry-run] prune:')
    expect(existsSync(join(orcaDest, 'sidebar.html'))).toBe(true)

    // Real runs prune all legacy files
    const orcaRes = await runSetup({
      target: 'orca',
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(orcaRes.exitCode).toBe(0)
    expect(orcaRes.stdout).toContain('pruned:')
    expect(existsSync(join(orcaDest, 'sidebar.html'))).toBe(false)
    expect(existsSync(join(orcaDest, 'sidebar.css'))).toBe(false)
    expect(existsSync(join(orcaDest, 'dist', 'sidebar.js'))).toBe(false)
    expect(existsSync(join(orcaDest, 'orca-plugin.json'))).toBe(true)

    const herdrRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(herdrRes.exitCode).toBe(0)
    expect(herdrRes.stdout).toContain('pruned:')
    expect(existsSync(join(herdrDest, 'main.js'))).toBe(false)
    expect(existsSync(join(herdrDest, 'jsconfig.json'))).toBe(false)
    expect(existsSync(join(herdrDest, 'gpui-kit.d.ts'))).toBe(false)
    expect(existsSync(join(herdrDest, 'mod.json'))).toBe(true)

    const rexRes = await runSetup({
      target: 'rex',
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(rexRes.exitCode).toBe(0)
    expect(rexRes.stdout).toContain('pruned:')
    expect(existsSync(join(rexDest, 'supersonic', 'osc.lua'))).toBe(false)
    expect(existsSync(join(rexDest, 'supersonic'))).toBe(false)
    expect(existsSync(join(rexDest, 'supersonic.lua'))).toBe(true)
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
    expect(existsSync(join(orcaDest, 'sidebar.html'))).toBe(false)
    expect(calls).toEqual([
      { bin: 'orca', args: ['plugin', 'validate', orcaDest] },
      { bin: 'orca', args: ['plugin', 'check', orcaDest] },
    ])
    expect(res.stdout).toContain(`orca plugin dev load ${orcaDest}`)
    expect(res.stdout).toContain('supersonic setup orca --load')
    expect(res.stdout).toContain('Settings → Plugins → Development folders…')
    expect(res.stdout).toContain('Supersonic: Open TUI')
    expect(res.stdout).toContain('Supersonic: Open Web App')
    expect(res.stdout).toContain('supersonic login --device')
  })

  it('supports supersonic setup orca --load (ok, approval_required exit 3, missing orca, check failure, load failure, and --dry-run)', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const orcaDest = join(homeDir, '.local', 'share', 'supersonic', 'plugins', 'orca')

    // 1. --dry-run with --load previews dev load without writing or calling host CLI
    const dryRunCmd = vi.fn<SetupCommandRunner>()
    const dryRes = await runSetup({
      target: 'orca',
      dryRun: true,
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: dryRunCmd,
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.stdout).toContain(`orca plugin dev load ${orcaDest}`)
    expect(dryRunCmd).not.toHaveBeenCalled()

    // 2. --load succeeds when validate, check, and dev load exit 0
    const okCalls: Array<{ bin: string; args: readonly string[] }> = []
    const okRes = await runSetup({
      target: 'orca',
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: async (bin, args) => {
        okCalls.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'Reloaded local.supersonic\n', stderr: '' }
      },
    })
    expect(okRes.exitCode).toBe(0)
    expect(okCalls).toEqual([
      { bin: 'orca', args: ['plugin', 'validate', orcaDest] },
      { bin: 'orca', args: ['plugin', 'check', orcaDest] },
      { bin: 'orca', args: ['plugin', 'dev', 'load', orcaDest] },
    ])
    expect(okRes.stdout).toContain(`orca plugin dev load ${orcaDest}: ok`)

    // 3. --load handles Orca's first-load approval_required (exit code 3) cleanly without failing setup
    const approvalRes = await runSetup({
      target: 'orca',
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: async (_bin, args) => {
        if (args[1] === 'dev' && args[2] === 'load') {
          return {
            ok: false,
            exitCode: 3,
            stdout: '',
            stderr: `approval_required\nTo approve, run: orca plugin dev load ${orcaDest} --approve fp_1234`,
          }
        }
        return { ok: true, exitCode: 0, stdout: '{"ok":true}\n', stderr: '' }
      },
    })
    expect(approvalRes.exitCode).toBe(0)
    expect(approvalRes.stderr).toBe('')
    expect(approvalRes.stdout).toContain('approval required')
    expect(approvalRes.stdout).toContain('--approve fp_1234')

    // 4. --load skips dev load cleanly when orca is missing on PATH
    const missingCalls: Array<{ bin: string; args: readonly string[] }> = []
    const missingRes = await runSetup({
      target: 'orca',
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: async (bin, args) => {
        missingCalls.push({ bin, args })
        return { ok: false, notFound: true, exitCode: 127, stdout: '', stderr: '' }
      },
    })
    expect(missingRes.exitCode).toBe(0)
    expect(missingCalls).toEqual([
      { bin: 'orca', args: ['plugin', 'validate', orcaDest] },
      { bin: 'orca', args: ['plugin', 'check', orcaDest] },
    ])
    expect(missingRes.stdout).toContain(
      `orca plugin dev load ${orcaDest}: skipped (orca not found on PATH)`,
    )

    // 5. --load skips dev load when validate/check fails
    const checkFailCalls: Array<{ bin: string; args: readonly string[] }> = []
    const checkFailRes = await runSetup({
      target: 'orca',
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: async (bin, args) => {
        checkFailCalls.push({ bin, args })
        if (args[1] === 'check') {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'panel check failed' }
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(checkFailRes.exitCode).toBe(1)
    expect(checkFailCalls).toEqual([
      { bin: 'orca', args: ['plugin', 'validate', orcaDest] },
      { bin: 'orca', args: ['plugin', 'check', orcaDest] },
    ])
    expect(checkFailRes.stdout).toContain('skipped (host checks failed)')

    // 6. --load fails non-zero when dev load hits a real runtime error (e.g. Orca not running)
    const loadErrRes = await runSetup({
      target: 'orca',
      load: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: async (_bin, args) => {
        if (args[1] === 'dev' && args[2] === 'load') {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'Orca host is not running' }
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(loadErrRes.exitCode).toBe(1)
    expect(loadErrRes.stderr).toContain('Orca host is not running')
  })

  it('rejects --load for non-orca targets and forwards --load for orca through runCli', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')

    const badHerdr = await runCli(['setup', 'herdr', '--load'], {
      homeDir,
      env: {},
      setupAssetsDir: assetsDir,
    })
    expect(badHerdr.exitCode).toBe(1)
    expect(badHerdr.stderr).toContain(
      'Option "--load" is only supported for "supersonic setup orca"',
    )

    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const orcaCliLoad = await runCli(['setup', 'orca', '--load', '--force'], {
      homeDir,
      env: {},
      setupAssetsDir: assetsDir,
      setupRunCommand: async (bin, args) => {
        calls.push({ bin, args })
        return { ok: true, exitCode: 0, stdout: 'Loaded\n', stderr: '' }
      },
    })
    expect(orcaCliLoad.exitCode).toBe(0)
    expect(calls.at(-1)?.args.slice(0, 3)).toEqual(['plugin', 'dev', 'load'])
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
      runCommand: missingBinRunner,
    })

    expect(res.exitCode).toBe(0)
    const luaDest = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')
    expect(existsSync(join(luaDest, 'supersonic.lua'))).toBe(true)
    expect(existsSync(join(luaDest, 'supersonic', 'osc.lua'))).toBe(false)
    expect(readFileSync(initLuaPath, 'utf8')).toBe('-- user custom init.lua\n')
    expect(res.stdout).toContain('package.path =')
    expect(res.stdout).toContain('require("supersonic")')
    expect(res.stdout).toContain(luaDest)
    expect(res.stdout).toContain('supersonic setup rex --write-init')
    expect(res.stdout).toContain('supersonic login --device')
    expect(res.stdout).toContain('ctrl+alt+s')
    expect(res.stdout).toContain('supersonic_tui')
    expect(res.stdout).toContain('ctrl+alt+o')
    expect(res.stdout).toContain('supersonic_tui_layer')
    expect(res.stdout).toContain('ctrl+alt+w')
    expect(res.stdout).toContain('supersonic_open_web')
    expect(res.stdout).toContain('npx skills add supersonic-hq/supersonic-agent-skills')
    expect(res.stdout).toContain('skipped (rex not found on PATH)')
    expect(res.stdout).toContain('skipped (lua5.4/lua/luajit not found on PATH)')
  })

  it('runs Rex host checks (rex version, rex config check, and Lua runtime loadability) and reports failures', async () => {
    const assetsDir = createFixtureAssets()
    const homeDir = makeTempDir('supersonic-home-')
    const calls: Array<{ bin: string; args: readonly string[] }> = []

    // Case 1: rex + lua fallback (lua5.4 missing, lua present) + rex config check after --write-init
    const fallbackRunner: SetupCommandRunner = async (bin, args) => {
      calls.push({ bin, args })
      if (bin === 'rex') {
        return { ok: true, exitCode: 0, stdout: 'rex 1.1.0-preview.1\n', stderr: '' }
      }
      if (bin === 'lua5.4') {
        return { ok: false, notFound: true, exitCode: 127, stdout: '', stderr: '' }
      }
      if (bin === 'lua') {
        return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      }
      return { ok: false, notFound: true, exitCode: 127, stdout: '', stderr: '' }
    }

    const initLuaPath = join(homeDir, '.config', 'rex', 'init.lua')
    const okRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: fallbackRunner,
    })

    expect(okRes.exitCode).toBe(0)
    expect(okRes.stderr).toBe('')
    expect(okRes.stdout).toContain('rex version: ok')
    expect(okRes.stdout).toContain(`rex config check ${initLuaPath}: ok`)
    expect(okRes.stdout).toContain('lua require("supersonic"): ok')
    expect(calls.map((c) => c.bin)).toEqual(['rex', 'rex', 'lua5.4', 'lua'])
    expect(calls[0]?.args).toEqual(['version'])
    expect(calls[1]?.args).toEqual(['config', 'check', initLuaPath])
    expect(calls[3]?.args[0]).toBe('-e')
    expect(calls[3]?.args[1]).toContain('require("supersonic")')

    // Case 2: Lua load check fails non-zero
    const failRes = await runSetup({
      target: 'rex',
      homeDir,
      env: {},
      assetsDir,
      runCommand: failingLuaRunner,
    })
    expect(failRes.exitCode).toBe(1)
    expect(failRes.stdout).toContain('lua5.4 require("supersonic"): failed (exit 1)')
    expect(failRes.stderr).toContain('syntax error near unexpected symbol')
  })

  it('safely wires ~/.config/rex/init.lua with --write-init (create, append, idempotent, conflict, --force, --dry-run)', async () => {
    const assetsDir = createFixtureAssets()

    // 1. Dry-run previews creation without writing init.lua or executing host commands
    const dryHome = makeTempDir('supersonic-rex-dry-')
    const dryInitPath = join(dryHome, '.config', 'rex', 'init.lua')
    const dryRunner = vi.fn<SetupCommandRunner>()
    const dryRes = await runSetup({
      target: 'rex',
      writeInit: true,
      dryRun: true,
      homeDir: dryHome,
      env: {},
      assetsDir,
      runCommand: dryRunner,
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.stdout).toContain('[dry-run] create:')
    expect(dryRes.stdout).toContain(dryInitPath)
    expect(dryRes.stdout).toContain('rex version')
    expect(dryRes.stdout).toContain(`rex config check ${dryInitPath}`)
    expect(dryRes.stdout).toContain('lua module load check')
    expect(dryRunner).not.toHaveBeenCalled()
    expect(existsSync(dryInitPath)).toBe(false)

    // 2. Append to existing user init.lua without clobbering user config
    const homeDir = makeTempDir('supersonic-rex-write-')
    const initLuaPath = join(homeDir, '.config', 'rex', 'init.lua')
    const luaDest = join(homeDir, '.config', 'rex', 'plugins', 'supersonic', 'lua')
    mkdirSync(dirname(initLuaPath), { recursive: true })
    writeFileSync(
      initLuaPath,
      '-- my custom Rex bindings\nrex.bind("cmd+k", "pane.close")\n',
      'utf8',
    )

    const appendRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(appendRes.exitCode).toBe(0)
    expect(appendRes.stdout).toContain('appended marker-delimited Supersonic plugin block')
    const afterAppend = readFileSync(initLuaPath, 'utf8')
    expect(afterAppend).toContain('-- my custom Rex bindings\nrex.bind("cmd+k", "pane.close")\n')
    expect(afterAppend).toContain(REX_INIT_START_MARKER)
    expect(afterAppend).toContain(REX_INIT_END_MARKER)
    expect(afterAppend).toContain(formatRexInitBlock(luaDest))

    // 3. Idempotent re-run leaves init.lua unchanged
    const rerunRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(rerunRes.exitCode).toBe(0)
    expect(rerunRes.stdout).toContain('marker-delimited Supersonic block already up to date')
    expect(readFileSync(initLuaPath, 'utf8')).toBe(afterAppend)

    // 4. Modified marker block conflicts without --force, updates only marker block with --force
    const modifiedContent =
      afterAppend.replace('supersonic_bin = "supersonic"', 'supersonic_bin = "/opt/supersonic"') +
      '\n-- trailing user config\n'
    writeFileSync(initLuaPath, modifiedContent, 'utf8')

    const conflictRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(conflictRes.exitCode).toBe(1)
    expect(conflictRes.stderr).toContain('Modified Supersonic marker block')
    expect(conflictRes.stderr).toContain('--write-init --force')
    expect(readFileSync(initLuaPath, 'utf8')).toBe(modifiedContent)

    const forcedRes = await runSetup({
      target: 'rex',
      writeInit: true,
      force: true,
      homeDir,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(forcedRes.exitCode).toBe(0)
    expect(forcedRes.stdout).toContain('updated marker-delimited Supersonic plugin block')
    const afterForce = readFileSync(initLuaPath, 'utf8')
    expect(afterForce).toContain('-- my custom Rex bindings')
    expect(afterForce).toContain('supersonic_bin = "supersonic"')
    expect(afterForce).toContain('-- trailing user config')

    // 5. Already-configured init.lua (without markers) is never duplicated or clobbered
    const manualHome = makeTempDir('supersonic-rex-manual-')
    const manualInitPath = join(manualHome, '.config', 'rex', 'init.lua')
    const manualContent = 'local s = require("supersonic")\ns.setup({ in_place = true })\n'
    mkdirSync(dirname(manualInitPath), { recursive: true })
    writeFileSync(manualInitPath, manualContent, 'utf8')

    const manualRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir: manualHome,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(manualRes.exitCode).toBe(0)
    expect(manualRes.stdout).toContain('already requires "supersonic"; not modified')
    expect(readFileSync(manualInitPath, 'utf8')).toBe(manualContent)

    // 6. Malformed/partial marker fails cleanly even with --force
    const brokenHome = makeTempDir('supersonic-rex-broken-')
    const brokenInitPath = join(brokenHome, '.config', 'rex', 'init.lua')
    mkdirSync(dirname(brokenInitPath), { recursive: true })
    writeFileSync(brokenInitPath, `${REX_INIT_START_MARKER}\n-- missing end marker\n`, 'utf8')

    const brokenRes = await runSetup({
      target: 'rex',
      writeInit: true,
      force: true,
      homeDir: brokenHome,
      env: {},
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(brokenRes.exitCode).toBe(1)
    expect(brokenRes.stderr).toContain('Unmatched Supersonic marker')

    // 7. Honors REX_CONFIG environment variable when wiring init.lua
    const customRexHome = makeTempDir('supersonic-rex-env-')
    const customInitPath = join(customRexHome, 'custom-rex-init.lua')
    const envRes = await runSetup({
      target: 'rex',
      writeInit: true,
      homeDir: customRexHome,
      env: { REX_CONFIG: customInitPath },
      assetsDir,
      runCommand: missingBinRunner,
    })
    expect(envRes.exitCode).toBe(0)
    expect(existsSync(customInitPath)).toBe(true)
    expect(readFileSync(customInitPath, 'utf8')).toContain(REX_INIT_START_MARKER)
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

    // Modify supersonic.lua to verify conflict check refuses overwrite without --force
    const mainLua = join(rexLuaDir, 'supersonic.lua')
    writeFileSync(mainLua, '-- user local edits\n', 'utf8')

    const conflictRes = await runSetup({ target: 'rex', homeDir, env: {}, assetsDir })
    expect(conflictRes.exitCode).toBe(1)
    expect(conflictRes.stderr).toContain('Refusing to overwrite modified file(s)')
    expect(conflictRes.stderr).toContain(mainLua)
    expect(conflictRes.stderr).toContain('--force')
    expect(readFileSync(mainLua, 'utf8')).toBe('-- user local edits\n')

    // With --force, overwrites modified file
    const forcedRes = await runSetup({ target: 'rex', force: true, homeDir, env: {}, assetsDir })
    expect(forcedRes.exitCode).toBe(0)
    expect(forcedRes.stdout).toContain('overwritten:')
    expect(readFileSync(mainLua, 'utf8')).toBe('return { setup = function() end }\n')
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

    const badWriteInitTarget = await runCli(['setup', 'herdr', '--write-init'])
    expect(badWriteInitTarget.exitCode).toBe(1)
    expect(badWriteInitTarget.stderr).toContain(
      '--write-init is only supported for the "rex" target',
    )

    const dryRunRes = await runCli(['setup', 'rex', '--dry-run', '--write-init'], {
      homeDir,
      env: {},
      setupAssetsDir: assetsDir,
      setupRunCommand: missingBinRunner,
    })
    expect(dryRunRes.exitCode).toBe(0)
    expect(dryRunRes.stdout).toContain('Dry run: supersonic setup rex')
    expect(dryRunRes.stdout).toContain('wrote marker-delimited Supersonic plugin block')
  })

  it('handles missing binaries cleanly in defaultSetupCommandRunner', async () => {
    const res = await defaultSetupCommandRunner('supersonic-nonexistent-binary-xyz', ['--version'])
    expect(res.ok).toBe(false)
    expect(res.notFound).toBe(true)
    expect(res.exitCode).toBe(127)
  })

  it('falls back to embedded plugin assets for standalone compiled binaries when disk assets are absent', async () => {
    const homeDir = makeTempDir('supersonic-embedded-home-')
    const embeddedAssets: Record<string, string> = {
      'herdr/mods/supersonic/mod.json': '{"name":"supersonic","version":"0.33.0"}\n',
      'orca/orca-plugin.json': '{"id":"supersonic-orca","manifestVersion":2}\n',
      'orca/worker/main.mjs': 'export default {}\n',
      'orca/dist/worker.mjs': 'export const bundled = true\n',
      'orca/README.md': '# Orca\n',
      'rex/lua/supersonic.lua': 'return { setup = function() end }\n',
    }

    // Dry-run works for all three targets without assetsDir on disk
    for (const target of ['herdr', 'orca', 'rex'] as const) {
      const dryRes = await runSetup({
        target,
        dryRun: true,
        homeDir,
        env: {},
        embeddedAssets,
        runCommand: missingBinRunner,
      })
      expect(dryRes.exitCode).toBe(0)
      expect(dryRes.stdout).toContain(`Dry run: supersonic setup ${target}`)
      expect(dryRes.stdout).toContain('[dry-run] create:')
    }

    // Actual write, idempotent unchanged, conflict detection, and --force overwrite from embedded assets
    const writeRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      embeddedAssets,
      runCommand: missingBinRunner,
    })
    expect(writeRes.exitCode).toBe(0)
    const modJsonPath = join(homeDir, '.config', 'herdr-app', 'mods', 'supersonic', 'mod.json')
    expect(readFileSync(modJsonPath, 'utf8')).toBe('{"name":"supersonic","version":"0.33.0"}\n')

    const unchangedRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      embeddedAssets,
      runCommand: missingBinRunner,
    })
    expect(unchangedRes.exitCode).toBe(0)
    expect(unchangedRes.stdout).toContain('unchanged:')

    writeFileSync(modJsonPath, '{"modified":true}\n', 'utf8')
    const conflictRes = await runSetup({
      target: 'herdr',
      homeDir,
      env: {},
      embeddedAssets,
      runCommand: missingBinRunner,
    })
    expect(conflictRes.exitCode).toBe(1)
    expect(conflictRes.stderr).toContain('Refusing to overwrite modified file(s)')

    const forceRes = await runSetup({
      target: 'herdr',
      force: true,
      homeDir,
      env: {},
      embeddedAssets,
      runCommand: missingBinRunner,
    })
    expect(forceRes.exitCode).toBe(0)
    expect(forceRes.stdout).toContain('overwritten:')
    expect(readFileSync(modJsonPath, 'utf8')).toBe('{"name":"supersonic","version":"0.33.0"}\n')
  })

  it('uses module-registered embedded plugin assets when embeddedAssets option is omitted', async () => {
    const homeDir = makeTempDir('supersonic-registered-embedded-home-')
    registerEmbeddedPluginAssets({
      'herdr/mods/supersonic/mod.json': '{"name":"supersonic","version":"0.33.0"}\n',
    })
    try {
      const res = await runSetup({
        target: 'herdr',
        dryRun: true,
        homeDir,
        env: {},
        runCommand: missingBinRunner,
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('[dry-run] create:')
    } finally {
      registerEmbeddedPluginAssets(undefined)
    }
  })
})
