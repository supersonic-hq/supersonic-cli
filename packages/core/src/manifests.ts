import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'

const HerdrPaneSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  command: z.string().min(1),
})

const HerdrActionSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  command: z.string().min(1),
})

const HerdrStartupSchema = z.object({
  command: z.string().min(1),
})

export const HerdrPluginManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+/),
  description: z.string().min(1),
  panes: z.array(HerdrPaneSchema).min(1),
  actions: z.array(HerdrActionSchema).min(1),
  startup: z.array(HerdrStartupSchema).optional(),
})

export type HerdrPluginManifest = z.infer<typeof HerdrPluginManifestSchema>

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

export function validateHerdrManifest(rawToml: string): HerdrPluginManifest {
  const parsed: unknown = parseToml(rawToml)
  return HerdrPluginManifestSchema.parse(parsed)
}

export function validateOrcaManifest(rawJson: string): OrcaPluginManifest {
  const parsed: unknown = JSON.parse(rawJson)
  return OrcaPluginManifestSchema.parse(parsed)
}
