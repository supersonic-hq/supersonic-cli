import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  validateHerdrModManifest,
  validateHerdrTemplate,
  validateOrcaManifest,
} from '../packages/core/src/manifests'

const root = process.cwd()

const herdrModDir = resolve(root, 'plugins/herdr/mods/supersonic')
const herdrModPath = resolve(herdrModDir, 'mod.json')
const herdrMainPath = resolve(herdrModDir, 'main.js')
if (!existsSync(herdrMainPath)) {
  throw new Error(`Missing Herdr mod entrypoint: ${herdrMainPath}`)
}
const herdrMod = validateHerdrModManifest(readFileSync(herdrModPath, 'utf8'))

const templatesDir = resolve(root, 'plugins/herdr/templates')
const templateFiles = readdirSync(templatesDir).filter((file) => file.endsWith('.md'))
if (templateFiles.length === 0) {
  throw new Error(`No Herdr templates found in ${templatesDir}`)
}
const validatedTemplates = templateFiles.map((file) => {
  const parsed = validateHerdrTemplate(readFileSync(resolve(templatesDir, file), 'utf8'))
  const expectedName = basename(file, '.md')
  if (parsed.name !== expectedName) {
    throw new Error(`Herdr template ${file} has name "${parsed.name}", expected "${expectedName}".`)
  }
  return parsed.name
})

const herdrAppProbe = spawnSync('herdr-app', ['--version'], { encoding: 'utf8' })
let herdrAppCheckNote = 'herdr-app not installed (type-checked via tsconfig.mod.json)'
if (herdrAppProbe.status === 0) {
  const check = spawnSync('herdr-app', ['check', herdrModDir], { encoding: 'utf8' })
  if (check.status !== 0) {
    throw new Error(`herdr-app check failed for ${herdrModDir}:\n${check.stdout}\n${check.stderr}`)
  }
  herdrAppCheckNote = `herdr-app check passed (${herdrAppProbe.stdout.trim()})`
}

const orcaPath = resolve(root, 'plugins/orca/orca-plugin.json')
const orcaSource = readFileSync(orcaPath, 'utf8')
const orcaManifest = validateOrcaManifest(orcaSource)

console.log(
  `Validated contracts: herdr mod (${herdrMod.title ?? 'supersonic'}, place=${herdrMod.place}, ${herdrAppCheckNote}), templates=[${validatedTemplates.join(', ')}], orca (${orcaManifest.id}@${orcaManifest.version})`,
)
