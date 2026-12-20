import { describe, expect, it } from 'vitest'
import { runCli } from './cli'

describe('runCli', () => {
  it('prints help text for --help and empty args', () => {
    const withHelp = runCli(['--help'])
    expect(withHelp.exitCode).toBe(0)
    expect(withHelp.stdout).toContain('Usage:')
    expect(withHelp.stderr).toBe('')

    const empty = runCli([])
    expect(empty.exitCode).toBe(0)
    expect(empty.stdout).toContain('supersonic 0.1.0')
  })

  it('prints version for --version and -v', () => {
    expect(runCli(['--version'])).toEqual({
      exitCode: 0,
      stdout: '0.1.0\n',
      stderr: '',
    })
    expect(runCli(['-v']).stdout).toBe('0.1.0\n')
  })

  it('returns exit code 1 for unknown commands', () => {
    const result = runCli(['unknown'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Unknown command: unknown')
  })
})
