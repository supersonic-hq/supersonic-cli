import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { validateHerdrManifest, validateOrcaManifest } from '../packages/core/src/manifests'

const root = process.cwd()

const herdrPath = resolve(root, 'plugins/herdr/herdr-plugin.toml')
const herdrSource = readFileSync(herdrPath, 'utf8')
const herdrManifest = validateHerdrManifest(herdrSource)

const orcaPath = resolve(root, 'plugins/orca/orca-plugin.json')
const orcaSource = readFileSync(orcaPath, 'utf8')
const orcaManifest = validateOrcaManifest(orcaSource)

console.log(
  `Validated manifests: herdr (${herdrManifest.name}@${herdrManifest.version}), orca (${orcaManifest.id}@${orcaManifest.version})`,
)
