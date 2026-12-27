import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { McpToolError, RestApiError } from '@supersonic/core'
import {
  formatCliError,
  formatCliJsonErrorPayload,
  hasFlag,
  parseFlagValue,
  parseRepeatableFlagValues,
  readStreamText,
  splitLeadingOptions,
} from './cli-shared'
import { PromptCancelledError } from './prompt-ui'

describe('cli-shared flag parsing, error formatting, and option splitting', () => {
  it('parses single, repeatable, and boolean flags', () => {
    const args = ['--board', 'ENG', '--board=OPS', '--json', '--role', 'dev', '--role=rev']
    expect(parseFlagValue(args, '--board')).toBe('ENG')
    expect(parseFlagValue(['--board=OPS'], '--board')).toBe('OPS')
    expect(parseFlagValue(args, '--missing')).toBeUndefined()
    expect(parseRepeatableFlagValues(args, '--board')).toEqual(['ENG', 'OPS'])
    expect(parseRepeatableFlagValues(args, '--role')).toEqual(['dev', 'rev'])
    expect(hasFlag(args, '--json')).toBe(true)
    expect(hasFlag(args, '--readonly')).toBe(false)
  })

  it('reads stream text cleanly', async () => {
    const stream = new PassThrough()
    stream.end('hello world\n')
    await expect(readStreamText(stream)).resolves.toBe('hello world\n')
  })

  it('formats CLI errors consistently for JSON and text modes', () => {
    const jsonErr = formatCliJsonErrorPayload('bad_arg', 'Bad arg', { status: 400 })
    expect(jsonErr.exitCode).toBe(1)
    expect(JSON.parse(jsonErr.stderr)).toEqual({
      error: { code: 'bad_arg', message: 'Bad arg', status: 400 },
    })

    const cancelled = formatCliError(new PromptCancelledError('Aborted'), true)
    expect(cancelled.exitCode).toBe(1)
    expect(JSON.parse(cancelled.stderr)).toMatchObject({
      error: { code: 'cancelled', message: 'Aborted' },
    })

    const mcpErr = formatCliError(
      new McpToolError('readonly_mode', 'Blocked', { status: 403 }),
      true,
    )
    expect(mcpErr.exitCode).toBe(1)
    expect(JSON.parse(mcpErr.stderr)).toMatchObject({
      error: { code: 'readonly_mode', status: 403 },
    })

    const restErr = formatCliError(new RestApiError(404, 'not_found', 'Missing'), false)
    expect(restErr.exitCode).toBe(1)
    expect(restErr.stderr).toContain('Missing')
  })

  it('splits leading global flags, version/help flags, and TUI shorthand flags', () => {
    const cmd = splitLeadingOptions(['--json', '--project', 'p-1', 'tasks', 'list'])
    expect(cmd).toEqual({
      ok: true,
      command: 'tasks',
      leadingArgs: ['--json', '--project', 'p-1'],
      subArgs: ['list'],
      rest: ['--json', '--project', 'p-1', 'list'],
    })

    const shorthand = splitLeadingOptions(['--view', 'docs', '--once'])
    expect(shorthand).toEqual({
      ok: true,
      command: 'tui',
      leadingArgs: ['--view', 'docs', '--once'],
      subArgs: [],
      rest: ['--view', 'docs', '--once'],
    })

    const invalid = splitLeadingOptions(['--unknown-flag', '--json'])
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(JSON.parse(invalid.result.stderr)).toMatchObject({
        error: { code: 'unknown_option' },
      })
    }
  })
})
