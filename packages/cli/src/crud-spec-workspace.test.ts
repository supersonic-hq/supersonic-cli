import { describe, expect, it } from 'vitest'
import { WORKSPACE_CRUD_COMMAND_GROUPS } from './crud-spec-workspace'

describe('crud-spec-workspace', () => {
  it('declares docs, search, backlinks, events, recurring, and attachments groups', () => {
    expect(WORKSPACE_CRUD_COMMAND_GROUPS.map((g) => g.name)).toEqual([
      'docs',
      'search',
      'backlinks',
      'events',
      'recurring',
      'attachments',
    ])

    const search = WORKSPACE_CRUD_COMMAND_GROUPS.find((g) => g.name === 'search')
    expect(search?.leaf?.mcpMappings[0]?.tool).toBe('search_workspace')

    const backlinks = WORKSPACE_CRUD_COMMAND_GROUPS.find((g) => g.name === 'backlinks')
    expect(backlinks?.leaf?.mcpMappings[0]?.tool).toBe('backlinks')

    for (const group of WORKSPACE_CRUD_COMMAND_GROUPS) {
      const specs = group.leaf ? [group.leaf] : (group.subcommands ?? [])
      expect(specs.length).toBeGreaterThan(0)
      for (const sub of specs) {
        expect(sub.mcpMappings.length).toBeGreaterThan(0)
      }
    }
  })
})
