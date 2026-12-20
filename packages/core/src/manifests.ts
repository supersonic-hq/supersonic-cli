import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

/**
 * Pinned upstream primary source for Orca plugin manifest format 2.
 * Vendored verbatim at `packages/core/schemas/orca-plugin.v2.schema.json`.
 */
export const ORCA_PLUGIN_V2_SCHEMA_SOURCE =
  'https://raw.githubusercontent.com/stablyai/orca/792687b82184aa97f2b55ad7f63d5025ff852097/docs/schemas/plugins/orca-plugin.v2.schema.json'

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

const KEBAB_ID_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SEMVER_REGEX =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const RESERVED_ORCA_IDS = new Set(['constructor', 'prototype'])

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

const OrcaAuthorSchema = z
  .object({
    name: z.string().min(1).max(256),
    url: z.string().max(2048).optional(),
  })
  .strict()

const OrcaEnginesSchema = z
  .object({
    orca: z
      .string()
      .max(64)
      .regex(/^>=\d+\.\d+\.\d+$/),
  })
  .strict()

const OrcaPanelIconPathSchema = z
  .object({
    path: z.string().min(1).max(4096),
    viewBox: z.string().optional(),
    mode: z.enum(['stroke', 'fill']).optional(),
  })
  .strict()

const OrcaPanelContributionSchema = z
  .object({
    id: z
      .string()
      .max(64)
      .regex(KEBAB_ID_REGEX)
      .refine((v) => !RESERVED_ORCA_IDS.has(v), 'Reserved panel id'),
    title: z.string().min(1).max(256),
    icon: z.union([z.string().min(1), OrcaPanelIconPathSchema]).optional(),
    entry: z.string().min(1).max(1024),
    ui: z.enum(['html', 'components']).optional(),
    whenHidden: z.enum(['keep-alive', 'unload']).optional(),
  })
  .strict()

const OrcaCommandContributionSchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(256),
    category: z.string().max(128).optional(),
    action: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const OrcaEventContributionSchema = z
  .object({
    on: z.enum(ORCA_EVENT_NAMES),
  })
  .strict()

const OrcaCapabilitySchema = z
  .object({
    kind: z.enum(ORCA_CAPABILITY_KINDS),
  })
  .strict()

const OrcaContributesSchema = z
  .object({
    panels: z.array(OrcaPanelContributionSchema).max(64).optional(),
    commands: z.array(OrcaCommandContributionSchema).max(256).optional(),
    events: z.array(OrcaEventContributionSchema).max(5).optional(),
    hooks: z.array(z.record(z.string(), z.unknown())).max(8).optional(),
    keybindings: z.array(z.record(z.string(), z.unknown())).max(256).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

/**
 * Strict validator for Orca plugin manifest format 2 derived directly from the
 * pinned upstream `orca-plugin.v2.schema.json`.
 */
export const OrcaPluginManifestV2Schema = z
  .object({
    $schema: z.string().max(2048).optional(),
    manifestVersion: z.literal(2),
    execution: z.enum(ORCA_EXECUTION_PROFILES),
    id: z
      .string()
      .max(64)
      .regex(KEBAB_ID_REGEX)
      .refine((v) => !RESERVED_ORCA_IDS.has(v), 'Reserved plugin id'),
    publisher: z.string().max(64).regex(KEBAB_ID_REGEX).optional(),
    name: z.string().min(1).max(256),
    version: z.string().regex(SEMVER_REGEX),
    description: z.string().max(4096).optional(),
    author: OrcaAuthorSchema.optional(),
    repository: z.string().max(2048).optional(),
    license: z.string().max(128).optional(),
    homepage: z
      .string()
      .max(2048)
      .regex(/^https:\/\/\S+$/)
      .optional(),
    icon: z.string().min(1).max(1024).optional(),
    engines: OrcaEnginesSchema,
    main: z.string().min(1).max(1024).optional(),
    pluginApi: z.literal(1).optional(),
    contributes: OrcaContributesSchema.optional(),
    capabilities: z.array(OrcaCapabilitySchema).max(32).optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (manifest.execution === 'trusted-worker' && !manifest.main) {
      ctx.addIssue({
        code: 'custom',
        path: ['main'],
        message: 'execution "trusted-worker" requires a "main" worker entry',
      })
    }
    if (manifest.execution !== 'trusted-worker' && manifest.main) {
      ctx.addIssue({
        code: 'custom',
        path: ['main'],
        message: '"main" requires execution "trusted-worker"',
      })
    }
    if (
      (manifest.execution === 'data' || manifest.execution === 'declarative') &&
      manifest.pluginApi !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['pluginApi'],
        message: `"pluginApi" is not allowed for execution "${manifest.execution}"`,
      })
    }
    if (
      (manifest.contributes?.events?.length ?? 0) > 0 &&
      manifest.execution !== 'trusted-worker'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributes', 'events'],
        message: '"contributes.events" requires execution "trusted-worker"',
      })
    }
  })

export type OrcaPluginManifestV2 = z.infer<typeof OrcaPluginManifestV2Schema>

export function validateOrcaManifest(rawJson: string): OrcaPluginManifestV2 {
  const parsed: unknown = JSON.parse(rawJson)
  return OrcaPluginManifestV2Schema.parse(parsed)
}
