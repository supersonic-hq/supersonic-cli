import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  validateHerdrModDirectory,
  validateHerdrTemplate,
  validateOrcaManifest,
} from '../packages/core/src/manifests'

const root = process.cwd()
const strict = process.argv.includes('--strict')

const validated: string[] = []
const pending: string[] = []

// 1. Herdr: real herdr-app mods/<name>/ contract (no fictional herdr-plugin.toml)
const herdrDir = resolve(root, 'plugins/herdr')
const herdrModsDir = join(herdrDir, 'mods')
const legacyHerdrToml = join(herdrDir, 'herdr-plugin.toml')

if (existsSync(legacyHerdrToml)) {
  throw new Error(
    'plugins/herdr/herdr-plugin.toml is not supported; Herdr uses plugins/herdr/mods/<name>/',
  )
}
if (!existsSync(herdrModsDir)) {
  throw new Error('plugins/herdr/mods/ is required for the Herdr plugin')
}

const modEntries = readdirSync(herdrModsDir, { withFileTypes: true }).filter((d) => d.isDirectory())
if (modEntries.length === 0) {
  throw new Error('plugins/herdr/mods/ contains no mod subdirectories')
}
const herdrAppProbe = spawnSync('herdr-app', ['--version'], { encoding: 'utf8' })
for (const entry of modEntries) {
  const modPath = join(herdrModsDir, entry.name)
  validateHerdrModDirectory(modPath)
  if (herdrAppProbe.status === 0) {
    const check = spawnSync('herdr-app', ['check', modPath], { encoding: 'utf8' })
    if (check.status !== 0) {
      throw new Error(`herdr-app check failed for ${modPath}:\n${check.stdout}\n${check.stderr}`)
    }
    validated.push(`herdr-mod:${entry.name} (herdr-app check passed)`)
  } else {
    validated.push(`herdr-mod:${entry.name}`)
  }
}
const templatesDir = join(herdrDir, 'templates')
if (existsSync(templatesDir)) {
  const templateFiles = readdirSync(templatesDir).filter((file) => file.endsWith('.md'))
  for (const file of templateFiles) {
    const parsed = validateHerdrTemplate(readFileSync(join(templatesDir, file), 'utf8'))
    const expectedName = basename(file, '.md')
    if (parsed.name !== expectedName) {
      throw new Error(
        `Herdr template ${file} has name "${parsed.name}", expected "${expectedName}".`,
      )
    }
    validated.push(`herdr-template:${parsed.name}`)
  }
}

// 2. Orca: real stablyai/orca orca-plugin.v2.schema.json contract (manifestVersion: 2)
const orcaDir = resolve(root, 'plugins/orca')
const orcaPath = resolve(orcaDir, 'orca-plugin.json')
if (existsSync(orcaPath)) {
  const orcaSource = readFileSync(orcaPath, 'utf8')
  const orcaManifest = validateOrcaManifest(orcaSource, { pluginDir: orcaDir })

  // Run `orca plugin validate` when the Orca CLI is installed on PATH.
  const whichOrca = spawnSync('which', ['orca'], { encoding: 'utf8' })
  let orcaCliStatus = 'skipped (orca CLI not installed)'
  if (whichOrca.status === 0 && whichOrca.stdout.trim().length > 0) {
    const cliValidation = spawnSync('orca', ['plugin', 'validate', orcaDir], {
      stdio: 'inherit',
    })
    if (cliValidation.status !== 0) {
      process.exit(cliValidation.status ?? 1)
    }
    orcaCliStatus = 'passed (orca plugin validate)'
  }

  validated.push(
    `orca:${orcaManifest.id}@${orcaManifest.version} (schema=orca-plugin.v2.schema.json, cli=${orcaCliStatus})`,
  )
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
