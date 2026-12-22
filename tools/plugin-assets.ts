import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface AssetCopySpec {
  src: string
  dest: string
}

export const PLUGIN_ASSET_FILES: readonly AssetCopySpec[] = [
  // Herdr: pure mod.json command-palette launcher
  {
    src: 'plugins/herdr/mods/supersonic/mod.json',
    dest: 'herdr/mods/supersonic/mod.json',
  },
  // Orca: pre-built panel-free v2 launcher bundle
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
    src: 'plugins/orca/README.md',
    dest: 'orca/README.md',
  },
  // Rex: thin Lua 5.1 launcher module
  {
    src: 'plugins/rex/lua/supersonic.lua',
    dest: 'rex/lua/supersonic.lua',
  },
]

export function buildOrcaPlugin(repoRoot: string): void {
  execFileSync('bun', ['run', '--cwd', join(repoRoot, 'plugins', 'orca'), 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
}

export function stagePluginAssets(repoRoot: string, assetsRoot: string): void {
  rmSync(assetsRoot, { recursive: true, force: true })
  mkdirSync(assetsRoot, { recursive: true })

  for (const spec of PLUGIN_ASSET_FILES) {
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

export function loadEmbeddedPluginAssets(repoRoot: string): Record<string, string> {
  const embedded: Record<string, string> = {}
  for (const spec of PLUGIN_ASSET_FILES) {
    const absSrc = join(repoRoot, spec.src)
    if (!existsSync(absSrc)) {
      throw new Error(`Missing required plugin asset: ${spec.src}`)
    }
    const content = readFileSync(absSrc, 'utf8')
    if (content.length === 0) {
      throw new Error(`Plugin asset is empty: ${spec.dest}`)
    }
    embedded[spec.dest] = content
  }
  return embedded
}
