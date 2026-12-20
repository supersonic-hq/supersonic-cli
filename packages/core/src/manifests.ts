import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Ajv2020 from 'ajv/dist/2020'
import { z } from 'zod'

/**
 * Pinned upstream primary source commit for Orca plugin manifest format 2.
 * Vendored verbatim at `packages/core/schemas/orca-plugin.v2.schema.json`.
 */
export const PINNED_ORCA_UPSTREAM_SHA = '792687b82184aa97f2b55ad7f63d5025ff852097'

export const ORCA_PLUGIN_V2_SCHEMA_SOURCE = `https://raw.githubusercontent.com/stablyai/orca/${PINNED_ORCA_UPSTREAM_SHA}/docs/schemas/plugins/orca-plugin.v2.schema.json`

/**
 * Real Herdr `mods/<name>/mod.json` contract from installed `~/.config/herdr-app/AGENTS.md`.
 * There is no `herdr-plugin.toml`; authoritative validation of GPUI mods is `herdr-app check <mod folder>`.
 */
export const HERDR_MOD_PLACES = ['right', 'left', 'top', 'bottom', 'none'] as const

const HerdrModOverlaySchema = z
  .object({
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
  })
  .strict()

const HerdrModPaletteEntrySchema = z
  .object({
    title: z.string().min(1),
    command: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    group: z.string().min(1).optional(),
    words: z.string().optional(),
  })
  .strict()

const HerdrModLinkHandlerSchema = z
  .object({
    kind: z.enum(['file', 'url']),
    pattern: z.string().min(1),
  })
  .strict()

export const HerdrModJsonSchema = z
  .object({
    place: z.enum(HERDR_MOD_PLACES).optional(),
    size: z.number().positive().optional(),
    title: z.string().min(1).optional(),
    overlay: HerdrModOverlaySchema.optional(),
    focusable: z.boolean().optional(),
    palette: z.array(HerdrModPaletteEntrySchema).optional(),
    link_handlers: z.array(HerdrModLinkHandlerSchema).optional(),
  })
  .strict()

export type HerdrModJson = z.infer<typeof HerdrModJsonSchema>

/**
 * Real `herdr-core` (`hc`) agent template contract (`~/.config/herdr-core/templates/<name>.md`).
 */
export const HerdrTemplateFrontmatterSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    description: z.string().min(1),
    command: z.string().min(1),
  })
  .strict()

export const HerdrTemplateSchema = HerdrTemplateFrontmatterSchema.extend({
  body: z.string().min(1),
})

export type HerdrTemplateFrontmatter = z.infer<typeof HerdrTemplateFrontmatterSchema>
export type HerdrTemplate = z.infer<typeof HerdrTemplateSchema>

export function validateHerdrTemplate(rawMarkdown: string): HerdrTemplate {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('Herdr template must start with YAML frontmatter delimited by --- lines.')
  }

  const frontmatterBlock = match[1] ?? ''
  const body = (match[2] ?? '').trim()
  const fields: Record<string, string> = {}

  for (const rawLine of frontmatterBlock.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) {
      throw new Error(`Invalid frontmatter line in Herdr template: "${line}"`)
    }
    const key = line.slice(0, colonIdx).trim()
    let value = line.slice(colonIdx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    fields[key] = value
  }

  return HerdrTemplateSchema.parse({
    ...fields,
    body,
  })
}

export interface HerdrModValidationResult {
  modDir: string
  hasMainJs: boolean
  hasLinkJs: boolean
  modJson?: HerdrModJson
}

export function validateHerdrModJson(rawJson: string): HerdrModJson {
  const parsed: unknown = JSON.parse(rawJson)
  return HerdrModJsonSchema.parse(parsed)
}

export function validateHerdrModDirectory(modDir: string): HerdrModValidationResult {
  if (existsSync(join(modDir, 'herdr-plugin.toml'))) {
    throw new Error(
      `Invalid Herdr mod directory "${modDir}": fictional herdr-plugin.toml is not supported by herdr-app`,
    )
  }

  const hasMainJs = existsSync(join(modDir, 'main.js'))
  const hasLinkJs = existsSync(join(modDir, 'link.js'))
  if (!hasMainJs && !hasLinkJs) {
    throw new Error(`Invalid Herdr mod directory "${modDir}": expected main.js or link.js`)
  }

  const modJsonPath = join(modDir, 'mod.json')
  const modJson = existsSync(modJsonPath)
    ? validateHerdrModJson(readFileSync(modJsonPath, 'utf8'))
    : undefined

  return {
    modDir,
    hasMainJs,
    hasLinkJs,
    ...(modJson ? { modJson } : {}),
  }
}

export const ORCA_EXECUTION_PROFILES = [
  'data',
  'declarative',
  'sandboxed-ui',
  'trusted-worker',
] as const

export const ORCA_CAPABILITY_KINDS = [
  'workspace:read',
  'workspace:write',
  'agent:read',
  'agent:launch',
  'terminal:send',
  'terminal:read',
  'notifications:show',
  'storage:own',
  'secrets:own',
  'settings:own',
  'appearance:write',
  'workspace:create',
  'automation:read',
  'automation:write',
  'history:read',
] as const

export const ORCA_EVENT_NAMES = [
  'workspace.created',
  'workspace.removed',
  'agent.status.changed',
  'workspace.changed',
  'editor.typography.changed',
] as const

export interface OrcaPluginManifestV2 {
  readonly manifestVersion: 2
  readonly execution: (typeof ORCA_EXECUTION_PROFILES)[number]
  readonly id: string
  readonly name: string
  readonly version: string
  readonly engines: { readonly orca: string }
  readonly pluginApi?: 1
  readonly main?: string
  readonly contributes?: {
    readonly panels?: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly entry: string
      readonly ui?: 'html' | 'components'
      readonly icon?: unknown
    }>
    readonly commands?: ReadonlyArray<{
      readonly id: string
      readonly title: string
      readonly action?: string
    }>
    readonly events?: ReadonlyArray<{ readonly on: string }>
    readonly settings?: ReadonlyArray<{ readonly key: string; readonly title: string }>
  }
  readonly capabilities?: ReadonlyArray<{ readonly kind: string }>
}

export interface ValidateOrcaManifestOptions {
  readonly schemaPath?: string
  readonly pluginDir?: string
}

interface SemverTuple {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSemver(version: string): SemverTuple | null {
  const cleaned = version.trim().replace(/^>=/, '')
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned)
  if (!match) {
    return null
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function defaultOrcaSchemaPath(): string {
  return resolve(import.meta.dirname, '../schemas/orca-plugin.v2.schema.json')
}

function resolveSchemaNode(
  node: Record<string, unknown>,
  root: Record<string, unknown>,
): Record<string, unknown> {
  const ref = node['$ref']
  if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
    const defName = ref.slice('#/$defs/'.length)
    const defs = root['$defs']
    if (isPlainObject(defs)) {
      const target = defs[defName]
      if (isPlainObject(target)) {
        return target
      }
    }
  }
  return node
}

function collectRequiredOrcaVersions(
  value: unknown,
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  path: string,
  out: Array<{ path: string; since: string }>,
): void {
  const resolved = resolveSchemaNode(node, root)
  const since = resolved['x-orca-since']
  if (typeof since === 'string') {
    out.push({ path, since })
  }
  const enumSince = resolved['x-orca-enum-since']
  if (typeof value === 'string' && isPlainObject(enumSince)) {
    const matchedSince = enumSince[value]
    if (typeof matchedSince === 'string') {
      out.push({ path: `${path}=${value}`, since: matchedSince })
    }
  }
  const items = resolved['items']
  if (Array.isArray(value) && isPlainObject(items)) {
    for (let index = 0; index < value.length; index++) {
      collectRequiredOrcaVersions(value[index], items, root, `${path}[${String(index)}]`, out)
    }
    return
  }
  const properties = resolved['properties']
  if (isPlainObject(value) && isPlainObject(properties)) {
    for (const [key, childValue] of Object.entries(value)) {
      const childSchema = properties[key]
      if (isPlainObject(childSchema)) {
        collectRequiredOrcaVersions(
          childValue,
          childSchema,
          root,
          path ? `${path}.${key}` : key,
          out,
        )
      }
    }
  }
}

function isExecutionProfile(value: unknown): value is (typeof ORCA_EXECUTION_PROFILES)[number] {
  return (
    value === 'data' ||
    value === 'declarative' ||
    value === 'sandboxed-ui' ||
    value === 'trusted-worker'
  )
}

function extractManifestSummary(parsed: Record<string, unknown>): OrcaPluginManifestV2 {
  const execution = parsed['execution']
  const id = parsed['id']
  const name = parsed['name']
  const version = parsed['version']
  const engines = parsed['engines']
  if (
    parsed['manifestVersion'] !== 2 ||
    !isExecutionProfile(execution) ||
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    !isPlainObject(engines) ||
    typeof engines['orca'] !== 'string'
  ) {
    throw new Error('Orca manifest failed required field extraction after JSON Schema validation.')
  }

  const contributesRaw = parsed['contributes']
  let contributes: OrcaPluginManifestV2['contributes']
  if (isPlainObject(contributesRaw)) {
    const panelsRaw = contributesRaw['panels']
    const commandsRaw = contributesRaw['commands']
    const eventsRaw = contributesRaw['events']
    const settingsRaw = contributesRaw['settings']

    const panels = Array.isArray(panelsRaw)
      ? panelsRaw.filter(isPlainObject).map((p) => {
          const ui: 'html' | 'components' | undefined =
            p['ui'] === 'html' ? 'html' : p['ui'] === 'components' ? 'components' : undefined
          return {
            id: String(p['id']),
            title: String(p['title']),
            entry: String(p['entry']),
            ...(ui !== undefined ? { ui } : {}),
            ...(p['icon'] !== undefined ? { icon: p['icon'] } : {}),
          }
        })
      : undefined

    const commands = Array.isArray(commandsRaw)
      ? commandsRaw.filter(isPlainObject).map((c) => ({
          id: String(c['id']),
          title: String(c['title']),
          ...(typeof c['action'] === 'string' ? { action: c['action'] } : {}),
        }))
      : undefined

    const events = Array.isArray(eventsRaw)
      ? eventsRaw.filter(isPlainObject).map((e) => ({ on: String(e['on']) }))
      : undefined

    const settings = Array.isArray(settingsRaw)
      ? settingsRaw.filter(isPlainObject).map((s) => ({
          key: String(s['key']),
          title: String(s['title']),
        }))
      : undefined

    contributes = {
      ...(panels ? { panels } : {}),
      ...(commands ? { commands } : {}),
      ...(events ? { events } : {}),
      ...(settings ? { settings } : {}),
    }
  }

  const capabilitiesRaw = parsed['capabilities']
  const capabilities = Array.isArray(capabilitiesRaw)
    ? capabilitiesRaw.filter(isPlainObject).map((c) => ({ kind: String(c['kind']) }))
    : undefined

  return {
    manifestVersion: 2,
    execution,
    id,
    name,
    version,
    engines: { orca: engines['orca'] },
    ...(parsed['pluginApi'] === 1 ? { pluginApi: 1 } : {}),
    ...(typeof parsed['main'] === 'string' ? { main: parsed['main'] } : {}),
    ...(contributes ? { contributes } : {}),
    ...(capabilities ? { capabilities } : {}),
  }
}

/**
 * Validates an Orca plugin manifest directly against the vendored upstream
 * Draft 2020-12 JSON Schema (`packages/core/schemas/orca-plugin.v2.schema.json`),
 * plus `x-orca-since` / `x-orca-enum-since`, reserved id, capability/event/setting,
 * and optional entry-file existence invariants.
 */
export function validateOrcaManifest(
  rawJson: string,
  options: ValidateOrcaManifestOptions = {},
): OrcaPluginManifestV2 {
  const schemaPath = options.schemaPath ?? defaultOrcaSchemaPath()
  const rawSchema: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'))
  if (!isPlainObject(rawSchema)) {
    throw new Error(`Invalid Orca JSON Schema at ${schemaPath}.`)
  }

  const ajv = new Ajv2020({ allErrors: true, strict: false })
  const validate = ajv.compile(rawSchema)
  const parsed: unknown = JSON.parse(rawJson)

  if (!validate(parsed) || !isPlainObject(parsed)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'}: ${err.message ?? 'invalid'}`)
      .join('; ')
    throw new Error(`Orca manifest failed orca-plugin.v2.schema.json validation: ${details}`)
  }

  if (parsed['publisher'] !== undefined) {
    throw new Error(
      'Orca manifest must omit deprecated "publisher" field (Orca derives publisher from repository owner).',
    )
  }

  const manifest = extractManifestSummary(parsed)

  if (manifest.id.startsWith('orca-')) {
    throw new Error(
      `Orca manifest id "${manifest.id}" must not start with reserved "orca-" prefix.`,
    )
  }

  if (manifest.id === 'constructor' || manifest.id === 'prototype') {
    throw new Error(`Orca manifest id "${manifest.id}" is reserved.`)
  }

  const engineMin = parseSemver(manifest.engines.orca)
  if (!engineMin) {
    throw new Error(`Invalid engines.orca range: "${manifest.engines.orca}".`)
  }

  const minWithoutPublisher = parseSemver('1.4.246')!
  if (compareSemver(engineMin, minWithoutPublisher) < 0) {
    throw new Error(
      `engines.orca must be >=1.4.246 when omitting deprecated "publisher" (got "${manifest.engines.orca}").`,
    )
  }

  const requirements: Array<{ path: string; since: string }> = []
  collectRequiredOrcaVersions(parsed, rawSchema, rawSchema, '', requirements)
  for (const req of requirements) {
    const reqVer = parseSemver(req.since)
    if (reqVer && compareSemver(engineMin, reqVer) < 0) {
      throw new Error(
        `Orca manifest field "${req.path}" requires Orca >=${req.since}, but engines.orca is "${manifest.engines.orca}".`,
      )
    }
  }

  if (manifest.execution === 'trusted-worker' && !manifest.main) {
    throw new Error('Orca manifest with execution "trusted-worker" must declare "main".')
  }
  if (manifest.execution !== 'trusted-worker' && manifest.main) {
    throw new Error(
      `Orca manifest field "main" requires execution "trusted-worker" (got "${manifest.execution}").`,
    )
  }
  if (
    (manifest.execution === 'data' || manifest.execution === 'declarative') &&
    manifest.pluginApi !== undefined
  ) {
    throw new Error(
      `Orca manifest field "pluginApi" is not allowed for execution "${manifest.execution}".`,
    )
  }
  if ((manifest.contributes?.events?.length ?? 0) > 0 && manifest.execution !== 'trusted-worker') {
    throw new Error('Orca manifest "contributes.events" requires execution "trusted-worker".')
  }

  const capabilities = new Set((manifest.capabilities ?? []).map((cap) => cap.kind))

  for (const event of manifest.contributes?.events ?? []) {
    if (event.on.startsWith('workspace.') && !capabilities.has('workspace:read')) {
      throw new Error(
        `Orca manifest event "${event.on}" requires declared capability "workspace:read".`,
      )
    }
    if (event.on.startsWith('agent.') && !capabilities.has('agent:read')) {
      throw new Error(
        `Orca manifest event "${event.on}" requires declared capability "agent:read".`,
      )
    }
  }

  if ((manifest.contributes?.settings?.length ?? 0) > 0 && !capabilities.has('settings:own')) {
    throw new Error(
      'Orca manifest contributes.settings requires declared capability "settings:own".',
    )
  }

  if (options.pluginDir) {
    if (manifest.main) {
      const mainPath = resolve(options.pluginDir, manifest.main)
      if (!existsSync(mainPath)) {
        throw new Error(`Orca manifest main entry does not exist: ${manifest.main}`)
      }
    }
    for (const panel of manifest.contributes?.panels ?? []) {
      const entryPath = resolve(options.pluginDir, panel.entry)
      if (!existsSync(entryPath)) {
        throw new Error(`Orca manifest panel "${panel.id}" entry does not exist: ${panel.entry}`)
      }
    }
  }

  return manifest
}
