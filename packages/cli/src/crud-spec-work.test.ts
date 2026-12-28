import { describe, expect, it } from 'vitest'
import { WORK_CRUD_COMMAND_GROUPS } from './crud-spec-work'

describe('crud-spec-work', () => {
  it('declares projects, members, boards, and tasks command groups with MCP mappings', () => {
    expect(WORK_CRUD_COMMAND_GROUPS.map((g) => g.name)).toEqual([
      'projects',
      'members',
      'boards',
      'tasks',
    ])

    const projects = WORK_CRUD_COMMAND_GROUPS.find((g) => g.name === 'projects')
    expect(projects?.subcommands?.map((s) => s.name)).toEqual([
      'list',
      'create',
      'rename',
      'context',
    ])

    const tasks = WORK_CRUD_COMMAND_GROUPS.find((g) => g.name === 'tasks')
    expect(tasks?.subcommands?.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'list',
        'read',
        'create',
        'update',
        'archive',
        'claim',
        'renew',
        'checkpoint',
        'handoff',
        'catch-up',
      ]),
    )

    for (const group of WORK_CRUD_COMMAND_GROUPS) {
      for (const sub of group.subcommands ?? []) {
        expect(sub.mcpMappings.length).toBeGreaterThan(0)
      }
    }
  })
})
