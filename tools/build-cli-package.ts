import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { buildOrcaPlugin, PLUGIN_ASSET_FILES, stagePluginAssets } from './plugin-assets'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')
const cliRoot = join(repoRoot, 'packages', 'cli')
const assetsRoot = join(cliRoot, 'assets')
const distRoot = join(cliRoot, 'dist')
const distEntry = join(distRoot, 'index.js')

function buildCliBundle(): void {
  rmSync(distRoot, { recursive: true, force: true })
  mkdirSync(distRoot, { recursive: true })

  execFileSync(
    'bun',
    [
      'build',
      join(cliRoot, 'src', 'index.ts'),
      '--target=node',
      '--format=esm',
      `--outfile=${distEntry}`,
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
    },
  )

  const raw = readFileSync(distEntry, 'utf8')
  if (/\bBun\./.test(raw)) {
    throw new Error('Bundled CLI output contains Bun.* API usage incompatible with Node.js')
  }
  if (/from\s+["']@supersonic\/core["']/.test(raw)) {
    throw new Error('Bundled CLI output still contains unresolved @supersonic/core import')
  }

  const withShebang = raw.startsWith('#!') ? raw : `#!/usr/bin/env node\n${raw}`
  writeFileSync(distEntry, withShebang, 'utf8')
  chmodSync(distEntry, 0o755)
}

const CliPackageJsonSchema = z.object({
  name: z.string().optional(),
  private: z.boolean().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
})

function verifyPackageJson(): void {
  const pkgPath = join(cliRoot, 'package.json')
  const pkg = CliPackageJsonSchema.parse(JSON.parse(readFileSync(pkgPath, 'utf8')))
  if (pkg.name !== '@supersonic-hq/cli') {
    throw new Error(
      `Expected packages/cli/package.json name "@supersonic-hq/cli", got "${pkg.name ?? ''}"`,
    )
  }
  if (pkg.private === true) {
    throw new Error('packages/cli/package.json must not set "private": true')
  }
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) {
      throw new Error(
        `Runtime dependency "${dep}" uses "${spec}"; workspace:* must not be published`,
      )
    }
  }
}

verifyPackageJson()
buildOrcaPlugin(repoRoot)
stagePluginAssets(repoRoot, assetsRoot)
buildCliBundle()
console.log(
  `Built @supersonic-hq/cli bundle (${distEntry}) and staged ${String(PLUGIN_ASSET_FILES.length)} plugin assets.`,
)
