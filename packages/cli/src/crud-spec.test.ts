import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CRUD_COMMAND_GROUPS,
  CliInputError,
  createStdinState,
  formatGroupHelp,
  formatSubcommandHelp,
  getCommandGroupSpec,
  loadJsonInput,
  loadTextInput,
  parseCommandArgs,
  parseNullableStringValue,
  splitGroupSubcommand,
} from './crud-spec'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-crud-spec-'))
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

describe('declarative CRUD command spec & parser', () => {
  it('parses repeatable string and integer flags and rejects unknown flags strictly', () => {
    const recurringGroup = getCommandGroupSpec('recurring')
    const createSub = recurringGroup.subcommands!.find((s) => s.name === 'create')!

    const parsed = parseCommandArgs(createSub, [
      '--title',
      'Weekly triage',
      '--stage',
      'Ready',
      '--cadence',
      'weekly',
      '--time-of-day',
      '09:00',
      '--day-of-week',
      '1',
      '--day-of-week=3',
      '--day-of-week',
      '5',
      '--paused',
      'false',
      '--readonly',
      '--json',
    ])

    expect(parsed.strings.get('--title')).toBe('Weekly triage')
    expect(parsed.strings.get('--stage')).toBe('Ready')
    expect(parsed.integerArrays.get('--day-of-week')).toEqual([1, 3, 5])
    expect(parsed.booleans.get('--paused')).toBe(false)
    expect(parsed.booleans.get('--readonly')).toBe(true)
    expect(parsed.booleans.get('--json')).toBe(true)

    expect(() => parseCommandArgs(createSub, ['--typo-flag', 'abc'])).toThrow(CliInputError)
    try {
      parseCommandArgs(createSub, ['--typo-flag'])
      expect.unreachable('expected unknown_flag error')
    } catch (err) {
      expect(err).toBeInstanceOf(CliInputError)
      if (err instanceof CliInputError) {
        expect(err.code).toBe('unknown_flag')
      }
    }

    expect(() => parseCommandArgs(createSub, ['--day-of-week', '8'])).toThrow(/must be <= 7/)
    expect(() => parseCommandArgs(createSub, ['--cadence', 'hourly'])).toThrow(
      /Expected one of: daily, weekly, monthly/,
    )
  })

  it('loads inline JSON, @file JSON, and stdin (-) while rejecting duplicate stdin usage', async () => {
    const dir = makeTempDir()
    const jsonFile = join(dir, 'workflow.json')
    writeFileSync(jsonFile, JSON.stringify({ roles: ['developer'] }), 'utf8')

    const stdin1 = new PassThrough()
    stdin1.end(JSON.stringify({ ok: true }))
    const state1 = createStdinState()

    expect(await loadJsonInput('{"a":1}', '--workflow', stdin1, state1)).toEqual({ a: 1 })
    expect(await loadJsonInput(`@${jsonFile}`, '--workflow', stdin1, state1)).toEqual({
      roles: ['developer'],
    })
    expect(await loadJsonInput('-', '--role-guidance', stdin1, state1)).toEqual({ ok: true })

    await expect(loadJsonInput('-', '--stage-replacements', stdin1, state1)).rejects.toMatchObject({
      code: 'duplicate_stdin',
    })

    const stdin2 = new PassThrough()
    stdin2.end('plain body')
    const state2 = createStdinState()
    expect(await loadTextInput('-', '--message', stdin2, state2)).toBe('plain body')
    await expect(
      loadJsonInput('{bad', '--workflow', stdin2, createStdinState()),
    ).rejects.toMatchObject({
      code: 'invalid_json',
    })
  })

  it('splits leading global flags cleanly before subcommands and generates help for every group and subcommand', () => {
    const tasksGroup = getCommandGroupSpec('tasks')
    const split = splitGroupSubcommand(tasksGroup, [
      '--project',
      'p-1',
      '--readonly',
      'catch-up',
      't-1',
      '--cursor',
      'c-1',
      '--json',
    ])
    expect(split.showGroupHelp).toBe(false)
    expect(split.subcommand?.name).toBe('catch-up')
    expect(split.remainingArgs).toEqual([
      '--project',
      'p-1',
      '--readonly',
      't-1',
      '--cursor',
      'c-1',
      '--json',
    ])

    for (const group of CRUD_COMMAND_GROUPS) {
      const groupHelp = formatGroupHelp(group)
      expect(groupHelp).toContain(`supersonic ${group.name}`)
      expect(groupHelp).toContain('--json')
      expect(groupHelp).toContain('--readonly')
      for (const sub of group.subcommands ?? []) {
        const subHelp = formatSubcommandHelp(group, sub)
        expect(subHelp).toContain(`supersonic ${group.name} ${sub.name}`)
        for (const flag of sub.flags ?? []) {
          expect(subHelp).toContain(flag.name)
        }
      }
    }

    expect(parseNullableStringValue('null')).toBeNull()
    expect(parseNullableStringValue('none')).toBeNull()
    expect(parseNullableStringValue('')).toBeNull()
    expect(parseNullableStringValue('2026-12-31')).toBe('2026-12-31')
  })

  it('declares projects rename, readonly list_events, and readonly list_recurring_tasks mappings cleanly', () => {
    const projectsGroup = getCommandGroupSpec('projects')
    const renameSub = projectsGroup.subcommands?.find((s) => s.name === 'rename')
    expect(renameSub).toBeDefined()
    expect(renameSub?.common?.project).toBe(true)
    expect(renameSub?.mcpMappings).toEqual([
      {
        tool: 'rename_project',
        params: {
          project_id: 'resolved:project_id',
          name: 'flag:--name',
        },
      },
    ])
    const renameHelp = formatSubcommandHelp(projectsGroup, renameSub!)
    expect(renameHelp).toContain('supersonic projects rename [options]')
    expect(renameHelp).toContain('--name NAME')
    expect(renameHelp).toContain('--project')
    expect(renameHelp).toContain('--readonly')

    const eventsListSub = getCommandGroupSpec('events').subcommands?.find((s) => s.name === 'list')
    expect(eventsListSub?.mcpMappings).toEqual([
      {
        tool: 'list_events',
        params: {
          project_id: 'resolved:project_id',
          cursor: 'flag:--cursor',
        },
      },
    ])

    const recurringListSub = getCommandGroupSpec('recurring').subcommands?.find(
      (s) => s.name === 'list',
    )
    expect(recurringListSub?.mcpMappings).toEqual([
      {
        tool: 'list_recurring_tasks',
        params: {
          project_id: 'resolved:project_id',
          board_id: 'resolved:board_id',
          cursor: 'flag:--cursor',
        },
      },
    ])
  })
})
