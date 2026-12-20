import { z } from 'zod'

export const HERDR_MOD_PLACEMENTS = ['right', 'left', 'top', 'bottom', 'none'] as const

export const HerdrModPlacementSchema = z.enum(HERDR_MOD_PLACEMENTS)
export type HerdrModPlacement = z.infer<typeof HerdrModPlacementSchema>

export const HerdrModPaletteEntrySchema = z.object({
  title: z.string().min(1),
  command: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
  group: z.string().min(1).optional(),
  words: z.string().optional(),
})

export type HerdrModPaletteEntry = z.infer<typeof HerdrModPaletteEntrySchema>

export const HerdrModLinkHandlerSchema = z.object({
  kind: z.enum(['file', 'url']),
  pattern: z.string().min(1),
})

export type HerdrModLinkHandler = z.infer<typeof HerdrModLinkHandlerSchema>

/**
 * Schema for real `herdr-app` mod descriptors (`~/.config/herdr-app/mods/<name>/mod.json`).
 */
export const HerdrModManifestSchema = z
  .object({
    place: HerdrModPlacementSchema,
    size: z.number().positive().optional(),
    title: z.string().min(1).optional(),
    focusable: z.boolean().optional(),
    overlay: z
      .object({
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    palette: z.array(HerdrModPaletteEntrySchema).optional(),
    link_handlers: z.array(HerdrModLinkHandlerSchema).optional(),
  })
  .strict()

export type HerdrModManifest = z.infer<typeof HerdrModManifestSchema>

/**
 * Schema for real `herdr-core` (`hc`) agent templates (`~/.config/herdr-core/templates/<name>.md`).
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

export const OrcaPluginManifestSchema = z.object({
  schemaVersion: z.literal(2),
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+/),
  description: z.string().min(1),
  permissions: z.array(z.string().min(1)),
  sidebar: z.object({
    id: z.string().min(1),
    title: z.string().min(1),
    entry: z.string().min(1),
  }),
  worker: z.object({
    entry: z.string().min(1),
  }),
})

export type OrcaPluginManifest = z.infer<typeof OrcaPluginManifestSchema>

export function validateHerdrModManifest(rawJson: string): HerdrModManifest {
  const parsed: unknown = JSON.parse(rawJson)
  return HerdrModManifestSchema.parse(parsed)
}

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

export function validateOrcaManifest(rawJson: string): OrcaPluginManifest {
  const parsed: unknown = JSON.parse(rawJson)
  return OrcaPluginManifestSchema.parse(parsed)
}
