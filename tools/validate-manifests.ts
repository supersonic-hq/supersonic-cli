import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validateHerdrModDirectory, validateOrcaManifest } from '../packages/core/src/manifests'

const root = process.cwd()
const strict = process.argv.includes('--strict')

const validated: string[] = []
const pending: string[] = []

// 1. Herdr: real herdr-app mods/<name>/ contract (no fictional herdr-plugin.toml)
const herdrDir = resolve(root, 'plugins/herdr')
const herdrModsDir = join(herdrDir, 'mods')
const legacyHerdrToml = join(herdrDir, 'herdr-plugin.toml')

if (existsSync(herdrModsDir)) {
  if (existsSync(legacyHerdrToml)) {
    throw new Error(
      'plugins/herdr/herdr-plugin.toml must be removed once plugins/herdr/mods/ exists',
    )
  }
  const modEntries = readdirSync(herdrModsDir, { withFileTypes: true }).filter((d) =>
    d.isDirectory(),
  )
  if (modEntries.length === 0) {
    throw new Error('plugins/herdr/mods/ contains no mod subdirectories')
  }
  for (const entry of modEntries) {
    validateHerdrModDirectory(join(herdrModsDir, entry.name))
    validated.push(`herdr-mod:${entry.name}`)
  }
} else if (existsSync(legacyHerdrToml)) {
  pending.push(
    'herdr (ENG-164: plugins/herdr has not migrated from legacy herdr-plugin.toml to real herdr-app mods/ layout yet)',
  )
}

// 2. Orca: real stablyai/orca orca-plugin.v2.schema.json contract (manifestVersion: 2)
const orcaPath = resolve(root, 'plugins/orca/orca-plugin.json')
if (existsSync(orcaPath)) {
  const orcaSource = readFileSync(orcaPath, 'utf8')
  const parsed: unknown = JSON.parse(orcaSource)
  const isObject = typeof parsed === 'object' && parsed !== null

  if (!isObject || 'manifestVersion' in parsed || !('schemaVersion' in parsed)) {
    const manifest = validateOrcaManifest(orcaSource)
    validated.push(`orca:${manifest.id}@${manifest.version}`)
  } else {
    pending.push(
      'orca (ENG-165: plugins/orca/orca-plugin.json still uses legacy pre-remediation schemaVersion format)',
    )
  }
}

for (const notice of pending) {
  console.warn(`[validate:manifests] PENDING MIGRATION: ${notice}`)
}

if (strict && pending.length > 0) {
  console.error(
    `[validate:manifests] --strict failed: ${String(pending.length)} plugin(s) still awaiting real upstream schema migration.`,
  )
  process.exit(1)
}

if (validated.length > 0) {
  console.log(`[validate:manifests] Validated: ${validated.join(', ')}`)
} else {
  console.log(
    `[validate:manifests] 0 plugin manifests validated (${String(pending.length)} pending upstream migration; run with --strict to enforce).`,
  )
}
