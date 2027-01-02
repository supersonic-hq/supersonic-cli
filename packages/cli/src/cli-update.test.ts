import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  UPDATE_HELP_TEXT,
  formatGlobalSkillsLine,
  formatSkillsUpdateTextResult,
  formatUpdateJsonResult,
  runUpdateCommand,
} from './cli-update'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-cli-update-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('cli-update formatters and command validation', () => {
  it('formats update JSON, skills text output, and global skills summary lines', () => {
    const updateJson = formatUpdateJsonResult(
      {
        action: 'up_to_date',
        channel: 'standalone',
        package_manager: null,
        current_version: '0.47.0',
        latest_version: '0.47.0',
        update_available: false,
        updated: false,
        installed_plugins: [],
      },
      0,
    )
    expect(updateJson.exitCode).toBe(0)
    expect(JSON.parse(updateJson.stdout)).toMatchObject({ action: 'up_to_date' })

    const skillsText = formatSkillsUpdateTextResult(
      {
        source: 'supersonic-hq/supersonic-agent-skills',
        scope: 'global',
        installed: true,
        action: 'up_to_date',
        updated: false,
        update_available: false,
        skills: ['supersonic'],
        installed_commit: 'abcdef1234567890',
        upstream_commit: 'abcdef1234567890',
        lock_path: null,
        command: null,
        fallback_command: 'npx skills update -g',
      },
      0,
    )
    expect(skillsText.exitCode).toBe(0)
    expect(skillsText.stdout).toContain('up to date')
    expect(skillsText.stdout).toContain('abcdef1')

    expect(
      formatGlobalSkillsLine({
        installed: false,
        action: 'not_installed',
        updated: false,
        update_available: false,
        skills: [],
        installed_commit: null,
        upstream_commit: null,
        fallback_command: 'npx skills update -g',
      }),
    ).toBeNull()

    expect(
      formatGlobalSkillsLine({
        installed: true,
        action: 'updated',
        updated: true,
        update_available: true,
        skills: ['supersonic'],
        installed_commit: '1111111111',
        upstream_commit: '2222222222',
        fallback_command: 'npx skills update -g',
      }),
    ).toContain('Updated global Supersonic skills')
  })

  it('serves help text and rejects unknown flags in runUpdateCommand', async () => {
    const dir = makeTempDir()
    const baseOpts = {
      cwd: dir,
      cacheDir: join(dir, 'cache'),
      env: {},
      platform: 'darwin' as const,
    }

    const helpRes = await runUpdateCommand(['--help'], baseOpts)
    expect(helpRes.exitCode).toBe(0)
    expect(helpRes.stdout).toBe(UPDATE_HELP_TEXT)

    const badFlag = await runUpdateCommand(['--bogus-flag', '--json'], baseOpts)
    expect(badFlag.exitCode).toBe(1)
    expect(JSON.parse(badFlag.stderr)).toMatchObject({
      error: { code: 'unknown_option' },
    })

    // Retired --background flag is rejected as an unknown option
    const retiredBg = await runUpdateCommand(['--background', '--json'], baseOpts)
    expect(retiredBg.exitCode).toBe(1)
    expect(JSON.parse(retiredBg.stderr)).toMatchObject({
      error: { code: 'unknown_option' },
    })

    // Unknown install channel returns manual_required (exit 0 on --check, exit 1 on update)
    const unknownCheck = await runUpdateCommand(['--check', '--json'], {
      ...baseOpts,
      updater: {
        currentVersion: '0.54.0',
        execPath: '/nix/store/abc-supersonic/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
      },
    })
    expect(unknownCheck.exitCode).toBe(0)
    expect(JSON.parse(unknownCheck.stdout)).toMatchObject({
      channel: 'unknown',
      action: 'manual_required',
      updated: false,
    })

    const unknownUpdate = await runUpdateCommand(['--json'], {
      ...baseOpts,
      updater: {
        currentVersion: '0.54.0',
        execPath: '/usr/local/bin/node',
        argv1: '/Users/dev/my-app/node_modules/@supersonic-hq/cli/dist/index.js',
      },
    })
    expect(unknownUpdate.exitCode).toBe(1)
    expect(JSON.parse(unknownUpdate.stdout)).toMatchObject({
      channel: 'unknown',
      action: 'manual_required',
      updated: false,
    })

    // Unsupported standalone platform returns manual_required
    const unsupportedPlatform = await runUpdateCommand(['--json'], {
      ...baseOpts,
      platform: 'freebsd',
      updater: {
        currentVersion: '0.54.0',
        execPath: '/usr/local/bin/supersonic',
        argv1: '/$bunfs/root/supersonic',
        arch: 'x64',
      },
    })
    expect(unsupportedPlatform.exitCode).toBe(1)
    expect(JSON.parse(unsupportedPlatform.stdout)).toMatchObject({
      channel: 'standalone',
      action: 'manual_required',
      updated: false,
    })
  })
})
