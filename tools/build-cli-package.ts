import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')
const cliRoot = join(repoRoot, 'packages', 'cli')
const assetsRoot = join(cliRoot, 'assets')
const distRoot = join(cliRoot, 'dist')
const distEntry = join(distRoot, 'index.js')

interface AssetCopySpec {
  src: string
  dest: string
}

const ASSET_FILES: readonly AssetCopySpec[] = [
  // Herdr: GPUI mod + hc templates
  {
    src: 'plugins/herdr/mods/supersonic/main.js',
    dest: 'herdr/mods/supersonic/main.js',
  },
  {
    src: 'plugins/herdr/mods/supersonic/mod.json',
    dest: 'herdr/mods/supersonic/mod.json',
  },
  {
    src: 'plugins/herdr/mods/supersonic/jsconfig.json',
    dest: 'herdr/mods/supersonic/jsconfig.json',
  },
  {
    src: 'plugins/herdr/templates/supersonic-dev.md',
    dest: 'herdr/templates/supersonic-dev.md',
  },
  {
    src: 'plugins/herdr/templates/supersonic-reviewer.md',
    dest: 'herdr/templates/supersonic-reviewer.md',
  },
  // Orca: pre-built v2 plugin bundle
  {
    src: 'plugins/orca/orca-plugin.json',
    dest: 'orca/orca-plugin.json',
  },
  {
    src: 'plugins/orca/worker/main.mjs',
    dest: 'orca/worker/main.mjs',
  },
  {
    src: 'plugins/orca/dist/worker.mjs',
    dest: 'orca/dist/worker.mjs',
  },
  {
    src: 'plugins/orca/dist/sidebar.js',
    dest: 'orca/dist/sidebar.js',
  },
  {
    src: 'plugins/orca/sidebar.html',
    dest: 'orca/sidebar.html',
  },
  {
    src: 'plugins/orca/sidebar.css',
    dest: 'orca/sidebar.css',
  },
  {
    src: 'plugins/orca/README.md',
    dest: 'orca/README.md',
  },
  // Rex: Lua 5.1 modules
  {
    src: 'plugins/rex/lua/supersonic.lua',
    dest: 'rex/lua/supersonic.lua',
  },
  {
    src: 'plugins/rex/lua/supersonic/osc.lua',
    dest: 'rex/lua/supersonic/osc.lua',
  },
]

function buildOrcaPlugin(): void {
  execFileSync('bun', ['run', '--cwd', join(repoRoot, 'plugins', 'orca'), 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
}

function stageAssets(): void {
  rmSync(assetsRoot, { recursive: true, force: true })
  mkdirSync(assetsRoot, { recursive: true })

  for (const spec of ASSET_FILES) {
    const absSrc = join(repoRoot, spec.src)
    const absDest = join(assetsRoot, spec.dest)
    if (!existsSync(absSrc)) {
      throw new Error(`Missing required plugin asset: ${spec.src}`)
    }
    mkdirSync(dirname(absDest), { recursive: true })
    copyFileSync(absSrc, absDest)
    const size = statSync(absDest).size
    if (size === 0) {
      throw new Error(`Staged plugin asset is empty: ${spec.dest}`)
    }
  }
}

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
buildOrcaPlugin()
stageAssets()
buildCliBundle()
console.log(
  `Built @supersonic-hq/cli bundle (${distEntry}) and staged ${String(ASSET_FILES.length)} plugin assets.`,
)
