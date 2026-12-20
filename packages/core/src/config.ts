import { z } from 'zod'

export const SUPERSONIC_VERSION = '0.1.0'

export const SupersonicProjectConfigSchema = z.object({
  project_id: z.uuid(),
  board_id: z.uuid().optional(),
  worktree_bootstrap: z.string().min(1).optional(),
})

export type SupersonicProjectConfig = z.infer<typeof SupersonicProjectConfigSchema>

export function parseSupersonicProjectConfig(rawJson: string): SupersonicProjectConfig {
  const parsed: unknown = JSON.parse(rawJson)
  return SupersonicProjectConfigSchema.parse(parsed)
}
