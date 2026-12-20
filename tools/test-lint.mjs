// Exercise the actual oxlint CLI, config, JS plugin loader, and type-aware TS rules together.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const dir = mkdtempSync('packages/core/src/lint-contract-')
const source = `${dir}/example.ts`

function check(exe, args, expected) {
  const { status, stdout, stderr } = spawnSync(exe, args, { encoding: 'utf8' })
  const output = stdout + stderr
  if (expected) {
    assert.equal(status, 1, output)
    assert.match(output, expected)
  } else {
    assert.equal(status, 0, output)
  }
}

function lint(code, expected) {
  writeFileSync(source, code)
  check('bunx', ['oxlint', '--type-aware', '--deny-warnings', source], expected)
}

try {
  const good = 'export const answer = (n: number): number => n + 1\n'
  lint(good, /sibling-test/)
  writeFileSync(`${dir}/example.test.ts`, 'export {}\n')
  lint(good)
  lint('async function save() { return 1 }\nsave()\n', /no-floating-promises/)
  lint('export const bad = (value: any): unknown => value\n', /no-explicit-any/)
  console.log('Lint contract passed: sibling-test, type-aware rules, and compliant controls.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
