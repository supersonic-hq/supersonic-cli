import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildOrcaPlugin, loadEmbeddedPluginAssets, PLUGIN_ASSET_FILES } from './plugin-assets'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '..')

function parseBuildArgs(argv: readonly string[]): { outfile: string; target?: string } {
  let outfile = join(repoRoot, 'dist', 'supersonic')
  let target: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--outfile' && i + 1 < argv.length) {
      outfile = resolve(process.cwd(), argv[i + 1]!)
      i += 1
      continue
    }
    if (arg.startsWith('--outfile=')) {
      outfile = resolve(process.cwd(), arg.slice('--outfile='.length))
      continue
    }
    if (arg === '--target' && i + 1 < argv.length) {
      target = argv[i + 1]
      i += 1
      continue
    }
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
      continue
    }
  }

  return target ? { outfile, target } : { outfile }
}

const { outfile, target } = parseBuildArgs(process.argv.slice(2))

buildOrcaPlugin(repoRoot)
const embeddedAssets = loadEmbeddedPluginAssets(repoRoot)

mkdirSync(dirname(outfile), { recursive: true })

const tempBuildDir = mkdtempSync(join(tmpdir(), 'supersonic-cli-build-'))
try {
  const assetsJsonPath = join(tempBuildDir, 'embedded-plugin-assets.json')
  const entryPath = join(tempBuildDir, 'entry.ts')
  const setupModulePath = join(repoRoot, 'packages', 'cli', 'src', 'setup.ts')
  const indexModulePath = join(repoRoot, 'packages', 'cli', 'src', 'index.ts')

  writeFileSync(assetsJsonPath, JSON.stringify(embeddedAssets), 'utf8')
  writeFileSync(
    entryPath,
    [
      `import { registerEmbeddedPluginAssets } from ${JSON.stringify(setupModulePath)}`,
      `import { main } from ${JSON.stringify(indexModulePath)}`,
      "import embeddedPluginAssets from './embedded-plugin-assets.json'",
      '',
      'registerEmbeddedPluginAssets(embeddedPluginAssets)',
      'process.exitCode = await main()',
      '',
    ].join('\n'),
    'utf8',
  )

  const buildArgs = [
    'build',
    entryPath,
    '--compile',
    ...(target ? [`--target=${target}`] : []),
    '--outfile',
    outfile,
  ]

  execFileSync('bun', buildArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
  })
} finally {
  rmSync(tempBuildDir, { recursive: true, force: true })
}

console.log(
  `Built standalone supersonic binary (${outfile}) with ${String(PLUGIN_ASSET_FILES.length)} embedded plugin assets.`,
)
