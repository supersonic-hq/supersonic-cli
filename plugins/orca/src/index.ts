import { SUPERSONIC_VERSION } from '@supersonic/core'

export interface OrcaPluginMetadata {
  readonly id: 'supersonic'
  readonly version: string
}

export function getOrcaPluginMetadata(): OrcaPluginMetadata {
  return {
    id: 'supersonic',
    version: SUPERSONIC_VERSION,
  }
}
