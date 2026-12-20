import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { validateHerdrManifest, type HerdrPluginManifest } from '@supersonic/core'

export {
  HERDR_AGENT_STATES,
  HERDR_PANE_PLACEMENTS,
  HerdrAgentStateEventSchema,
  HerdrAgentStateSchema,
  HerdrBindingRecordSchema,
  HerdrPaneInfoSchema,
  HerdrPanePlacementSchema,
  HerdrSessionStateSchema,
  HerdrSocketResponseSchema,
  hasHerdrHostRuntime,
  hasRemoteTarget,
  isPlainSshFallback,
  normalizeHerdrAgentState,
  resolveHerdrEnvironment,
  resolveHerdrRemoteTarget,
  resolveHerdrRuntimeMode,
  type HerdrAgentState,
  type HerdrAgentStateEvent,
  type HerdrBindingRecord,
  type HerdrPaneInfo,
  type HerdrPanePlacement,
  type HerdrRemoteTarget,
  type HerdrRuntimeEnv,
  type HerdrRuntimeMode,
  type HerdrSessionState,
  type HerdrSocketResponse,
} from './protocol'

export {
  HerdrHostDriver,
  sendHerdrSocketRequest,
  type CreateAgentPaneOptions,
  type HerdrAgentSpawnerOptions,
  type HerdrCommandExecutor,
  type HerdrCommandResult,
  type HerdrHostDriverOptions,
} from './driver'

export {
  HERDR_SESSION_FILENAME,
  HerdrCockpitBridge,
  executeHerdrAction,
  herdrSessionFilePath,
  loadHerdrSessionState,
  restoreHerdrSession,
  saveHerdrSessionState,
  type ExecuteHerdrActionContext,
  type HerdrActionResult,
  type HerdrBlockedAlert,
  type HerdrManifestActionId,
  type RestoreHerdrSessionResult,
} from './state'

export const HERDR_MANIFEST_PATH = resolve(import.meta.dirname, '../herdr-plugin.toml')

export function loadBundledHerdrManifest(): HerdrPluginManifest {
  return validateHerdrManifest(readFileSync(HERDR_MANIFEST_PATH, 'utf8'))
}
