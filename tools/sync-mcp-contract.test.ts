import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseMcpToolsContract, syncMcpContract } from './sync-mcp-contract'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-sync-contract-'))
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

const VALID_CONTRACT = JSON.stringify(
  {
    schema_version: 1,
    title: 'Supersonic MCP Tools',
    description: 'Test catalog',
    server: { name: 'supersonic-tasks', version: '0.1.0' },
    tools: [
      {
        name: 'list_projects',
        description: 'List active projects.',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
    ],
  },
  null,
  2,
)

describe('syncMcpContract', () => {
  it('copies a valid upstream mcp-tools.json contract and supports --check', () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'upstream.json')
    const targetPath = join(dir, 'pinned.json')
    writeFileSync(sourcePath, VALID_CONTRACT, 'utf8')

    const first = syncMcpContract({ cwd: dir, sourcePath, targetPath })
    expect(first.changed).toBe(true)
    expect(first.toolCount).toBe(1)
    expect(readFileSync(targetPath, 'utf8')).toBe(`${VALID_CONTRACT}\n`)

    const second = syncMcpContract({ cwd: dir, sourcePath, targetPath, checkOnly: true })
    expect(second.changed).toBe(false)
  })

  it('throws on drift in checkOnly mode and rejects invalid schemas', () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'upstream.json')
    const targetPath = join(dir, 'pinned.json')
    writeFileSync(sourcePath, VALID_CONTRACT, 'utf8')
    writeFileSync(targetPath, '{}\n', 'utf8')

    expect(() => syncMcpContract({ cwd: dir, sourcePath, targetPath, checkOnly: true })).toThrow(
      /differs from upstream/,
    )
    expect(() => parseMcpToolsContract('{"schema_version":2,"tools":[]}')).toThrow(
      /Unsupported mcp-tools.json schema_version/,
    )
    expect(() => parseMcpToolsContract('{"schema_version":1,"tools":[]}')).toThrow(
      /Invalid mcp-tools\.json/,
    )
  })
})
