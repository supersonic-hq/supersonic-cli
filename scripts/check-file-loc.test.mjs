import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MAX_FILE_LOC,
  TIGHTEN_COMMAND,
  countPhysicalLines,
  evaluateFileLoc,
  isInScopeFile,
} from './check-file-loc.mjs'

const SCRIPT_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'check-file-loc.mjs')

function makeLines(count, trailingNewline = true) {
  if (count === 0) return ''
  const body = Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
  return trailingNewline ? `${body}\n` : body
}

function createTempRepo(files, baseline = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'supersonic-file-loc-'))

  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)

  const writeRel = (relPath, content) => {
    const fullPath = join(dir, relPath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content, 'utf8')
  }

  writeRel('scripts/file-loc-baseline.json', `${JSON.stringify(baseline, null, 2)}\n`)
  for (const [relPath, content] of Object.entries(files)) {
    writeRel(relPath, content)
  }

  return { dir, writeRel }
}

function runCli(cwd, args = []) {
  return spawnSync('node', [SCRIPT_PATH, ...args], {
    cwd,
    encoding: 'utf8',
  })
}

describe('countPhysicalLines', () => {
  it('counts empty, LF, CRLF, and missing trailing newline accurately', () => {
    assert.equal(countPhysicalLines(''), 0)
    assert.equal(countPhysicalLines(Buffer.from('')), 0)
    assert.equal(countPhysicalLines('\n'), 1)
    assert.equal(countPhysicalLines('a'), 1)
    assert.equal(countPhysicalLines('a\n'), 1)
    assert.equal(countPhysicalLines('a\nb'), 2)
    assert.equal(countPhysicalLines('a\nb\n'), 2)
    assert.equal(countPhysicalLines('a\n\n'), 2)
    assert.equal(countPhysicalLines('a\r\nb\r\n'), 2)
    assert.equal(countPhysicalLines('a\r\nb'), 2)
    assert.equal(countPhysicalLines(Buffer.from('one\ntwo\nthree')), 3)
    assert.equal(countPhysicalLines(Buffer.from('one\ntwo\nthree\n')), 3)
  })
})

describe('isInScopeFile', () => {
  it('includes authored source files across allowed roots and extensions', () => {
    const included = [
      'packages/core/src/tui.ts',
      'packages/cli/src/view.tsx',
      'packages/cli/src/helper.js',
      'packages/cli/src/widget.jsx',
      'packages/core/src/mod.mts',
      'packages/core/src/mod.cts',
      'packages/core/src/mod.mjs',
      'packages/core/src/mod.cjs',
      'packages/cli/src/theme.css',
      'plugins/rex/init.lua',
      'plugins/rex/lua/supersonic.lua',
      'plugins/herdr/mods/supersonic/main.js',
      'plugins/orca/worker/main.mjs',
      'scripts/verify-plugins-docker.sh',
      'scripts/check-file-loc.mjs',
      'tools/validate-manifests.ts',
      'docker/mock-mcp-server.mjs',
      'docker/verify-in-container.sh',
    ]

    for (const file of included) {
      assert.equal(isInScopeFile(file), true, `expected ${file} to be in scope`)
    }
  })

  it('excludes tests, harnesses, generated assets, vendored types, and out-of-scope paths', () => {
    const excluded = [
      'packages/core/src/tui.test.ts',
      'packages/core/src/tui.spec.ts',
      'scripts/check-file-loc.test.mjs',
      'packages/core/src/testing/fake-board.ts',
      'packages/core/test/helper.ts',
      'packages/core/tests/helper.ts',
      'packages/core/e2e/smoke.ts',
      'packages/core/integration/flow.ts',
      'plugins/rex/tests/supersonic_test.lua',
      'plugins/rex/lua/helper_test.lua',
      'packages/cli/assets/bundle.js',
      'packages/cli/assets/nested/chunk.mjs',
      'plugins/rex/types/rex.api.lua',
      'plugins/rex/types/rex.lua',
      'plugins/orca/types/orca.d.ts',
      'plugins/herdr/types/herdr.d.ts',
      'plugins/herdr/mods/supersonic/gpui-kit.d.ts',
      'plugins/herdr/mods/gpui-kit.d.ts',
      'README.md',
      'AGENTS.md',
      'vitest.config.ts',
      'packages/core/schemas/mcp-tools.json',
      'packages/cli/README.md',
      '.github/workflows/ci.yml',
      'docker/plugins-verify.Dockerfile',
    ]

    for (const file of excluded) {
      assert.equal(isInScopeFile(file), false, `expected ${file} to be excluded`)
    }
  })
})

describe('evaluateFileLoc', () => {
  it('passes when all files are within limit or exactly at baseline ceiling', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/small.ts': MAX_FILE_LOC,
        'packages/core/src/big.ts': 1500,
      },
      baseline: {
        'packages/core/src/big.ts': 1500,
      },
    })

    assert.equal(result.ok, true)
    assert.deepEqual(result.errors, [])
  })

  it('fails when an unbaselined file exceeds 1,200 lines', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/new-big.ts': 1201,
      },
      baseline: {},
    })

    assert.equal(result.ok, false)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0]?.kind, 'exceeds-limit')
    assert.match(result.errors[0]?.message ?? '', /1201 lines exceeds max 1200/)
  })

  it('fails when a baselined file grows beyond its ceiling', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/big.ts': 1505,
      },
      baseline: {
        'packages/core/src/big.ts': 1500,
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0]?.kind, 'baseline-exceeded')
    assert.match(result.errors[0]?.message ?? '', /1505 lines exceeds baseline ceiling of 1500/)
  })

  it('fails when a baselined file shrinks above 1,200 and prints the tighten command', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/big.ts': 1400,
      },
      baseline: {
        'packages/core/src/big.ts': 1500,
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0]?.kind, 'baseline-shrink')
    assert.match(result.errors[0]?.message ?? '', new RegExp(TIGHTEN_COMMAND))
  })

  it('fails on stale <= 1,200 and deleted/out-of-scope baseline entries with tighten hint', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/resolved.ts': 1200,
      },
      baseline: {
        'packages/core/src/deleted.ts': 1400,
        'packages/core/src/resolved.ts': 1350,
        'packages/core/src/testing/fake-board.ts': 1461,
      },
    })

    assert.equal(result.ok, false)
    assert.deepEqual(
      result.errors.map((e) => e.kind),
      ['stale-baseline', 'baseline-resolved', 'stale-baseline'],
    )
    for (const err of result.errors) {
      assert.match(err.message, new RegExp(TIGHTEN_COMMAND))
    }
  })

  it('fails on invalid baseline values (<= 1,200 or non-integer)', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/a.ts': 100,
        'packages/core/src/b.ts': 100,
        'packages/core/src/c.ts': 100,
        'packages/core/src/d.ts': 100,
      },
      baseline: {
        'packages/core/src/a.ts': 1200,
        'packages/core/src/b.ts': 1250.5,
        'packages/core/src/c.ts': '1500',
        'packages/core/src/d.ts': null,
      },
    })

    assert.equal(result.ok, false)
    assert.equal(result.hasInvalidBaseline, true)
    assert.equal(result.errors.length, 4)
    for (const err of result.errors) {
      assert.equal(err.kind, 'invalid-baseline')
    }
  })

  it('tighten lowers and removes entries sorted by key, never raises or adds, and keeps errors', () => {
    const result = evaluateFileLoc({
      fileLineCounts: {
        'packages/core/src/shrunk.ts': 1310,
        'packages/core/src/resolved.ts': 1190,
        'packages/core/src/grew.ts': 1610,
        'packages/core/src/new-offender.ts': 1250,
        'packages/core/src/unchanged.ts': 1400,
      },
      baseline: {
        'packages/core/src/unchanged.ts': 1400,
        'packages/core/src/shrunk.ts': 1500,
        'packages/core/src/resolved.ts': 1300,
        'packages/core/src/deleted.ts': 1450,
        'packages/core/src/grew.ts': 1600,
      },
      tighten: true,
    })

    assert.equal(result.ok, false)
    assert.deepEqual(Object.keys(result.nextBaseline), [
      'packages/core/src/grew.ts',
      'packages/core/src/shrunk.ts',
      'packages/core/src/unchanged.ts',
    ])
    assert.deepEqual(result.nextBaseline, {
      'packages/core/src/grew.ts': 1600,
      'packages/core/src/shrunk.ts': 1310,
      'packages/core/src/unchanged.ts': 1400,
    })
    assert.deepEqual(
      result.errors.map((e) => [e.kind, e.file]),
      [
        ['baseline-exceeded', 'packages/core/src/grew.ts'],
        ['exceeds-limit', 'packages/core/src/new-offender.ts'],
      ],
    )
  })
})

describe('CLI end-to-end with git ls-files', () => {
  it('catches untracked offenders, respects .gitignore, and skips deleted tracked files', () => {
    const { dir } = createTempRepo(
      {
        '.gitignore': 'packages/cli/src/ignored.ts\n',
        'packages/cli/src/ignored.ts': makeLines(1500),
        'packages/core/src/testing/fake-board.ts': makeLines(1500),
        'plugins/rex/types/rex.api.lua': makeLines(2200),
        'plugins/rex/lua/supersonic.lua': makeLines(1200),
        'packages/core/src/tracked-deleted.ts': makeLines(1300),
      },
      {
        'packages/core/src/tracked-deleted.ts': 1300,
      },
    )

    try {
      const add = spawnSync('git', ['add', 'packages/core/src/tracked-deleted.ts'], {
        cwd: dir,
        encoding: 'utf8',
      })
      assert.equal(add.status, 0, add.stderr)

      const initial = runCli(dir)
      assert.equal(initial.status, 0, initial.stdout + initial.stderr)

      // Delete the tracked file from working tree without staging: should not crash with ENOENT,
      // and should fail with stale baseline instead.
      unlinkSync(join(dir, 'packages/core/src/tracked-deleted.ts'))
      const afterDelete = runCli(dir)
      assert.equal(afterDelete.status, 1)
      assert.match(afterDelete.stderr, /stale baseline entry/)

      // --tighten removes the deleted file entry and exits 0.
      const tightened = runCli(dir, ['--tighten'])
      assert.equal(tightened.status, 0, tightened.stdout + tightened.stderr)
      const saved = JSON.parse(readFileSync(join(dir, 'scripts/file-loc-baseline.json'), 'utf8'))
      assert.deepEqual(saved, {})

      // Add an untracked oversized Lua file: must be caught.
      writeFileSync(join(dir, 'plugins/rex/lua/oversized.lua'), makeLines(1201), 'utf8')
      const luaFail = runCli(dir)
      assert.equal(luaFail.status, 1)
      assert.match(luaFail.stderr, /plugins\/rex\/lua\/oversized\.lua: 1201 lines exceeds max 1200/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CLI --tighten rewrites lowered/removed entries while still exiting non-zero on violations', () => {
    const { dir } = createTempRepo(
      {
        'packages/core/src/shrunk.ts': makeLines(1250),
        'packages/core/src/resolved.ts': makeLines(900),
        'packages/core/src/grew.ts': makeLines(1410),
        'packages/core/src/new-offender.ts': makeLines(1300),
      },
      {
        'packages/core/src/shrunk.ts': 1350,
        'packages/core/src/resolved.ts': 1300,
        'packages/core/src/grew.ts': 1400,
      },
    )

    try {
      const result = runCli(dir, ['--tighten'])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /packages\/core\/src\/grew\.ts: 1410 lines exceeds baseline/)
      assert.match(result.stderr, /packages\/core\/src\/new-offender\.ts: 1300 lines exceeds max/)

      const savedRaw = readFileSync(join(dir, 'scripts/file-loc-baseline.json'), 'utf8')
      const saved = JSON.parse(savedRaw)
      assert.deepEqual(saved, {
        'packages/core/src/grew.ts': 1400,
        'packages/core/src/shrunk.ts': 1250,
      })
      assert.deepEqual(Object.keys(saved), [
        'packages/core/src/grew.ts',
        'packages/core/src/shrunk.ts',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects unknown CLI arguments', () => {
    const { dir } = createTempRepo({}, {})
    try {
      const result = runCli(dir, ['--unknown-flag'])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Unknown option: --unknown-flag/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
