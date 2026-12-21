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

export {
  PINNED_ORCA_UPSTREAM_SHA,
  validateOrcaPluginManifest,
  type OrcaV2ManifestSummary,
  type ValidateOrcaManifestOptions,
} from './manifest-validator'

export {
  default as activate,
  deactivate,
  isLocalOrcaWorkspace,
  isWslPath,
  OrcaSupersonicWorker,
  SUPERSONIC_TERMINAL_TITLE,
  SUPERSONIC_TUI_COMMAND,
  type OpenWebResult,
  type OrcaWorkerOptions,
} from './worker'
