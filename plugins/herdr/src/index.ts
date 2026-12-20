import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  validateHerdrModJson,
  validateHerdrTemplate,
  type HerdrModJson,
  type HerdrTemplate,
} from '@supersonic/core'

export {
  HERDR_AGENT_STATES,
  HERDR_APP_LABELS,
  HERDR_PLACES,
  HERDR_SUPERSONIC_LABELS,
  HcListResultSchema,
  HcMachineListResultSchema,
  HcMachineSummarySchema,
  HcReadResultSchema,
  HcSendResultSchema,
  HcStatusRecordSchema,
  HcTemplateSummarySchema,
  HcTemplatesListResultSchema,
  HcTerminalLifecycleStateSchema,
  HcTerminalRawSchema,
  HerdrAgentStateEventSchema,
  HerdrAgentStateSchema,
  HerdrBindingRecordSchema,
  HerdrPlaceSchema,
  HerdrSessionStateSchema,
  hasHerdrCoreRuntime,
  hasRemoteTarget,
  isPlainSshFallback,
  normalizeHcTerminal,
  normalizeHerdrAgentState,
  resolveHerdrAppHome,
  resolveHerdrEnvironment,
  resolveHerdrRemoteTarget,
  resolveHerdrRuntimeMode,
  splitTerminalAddress,
  stripMachinePrefix,
  type HcListResult,
  type HcMachineView,
  type HcReadResult,
  type HcSendResult,
  type HcStatusRecord,
  type HcTemplateSummary,
  type HcTerminalInfo,
  type HcTerminalLifecycleState,
  type HcTerminalRaw,
  type HerdrAgentState,
  type HerdrAgentStateEvent,
  type HerdrBindingRecord,
  type HerdrPlace,
  type HerdrRemoteTarget,
  type HerdrRuntimeEnv,
  type HerdrRuntimeMode,
  type HerdrSessionState,
} from './protocol'

export {
  HerdrHostDriver,
  buildEnvArgv,
  defaultCommandExecutor,
  type AddMachineOptions,
  type CreateAgentTerminalOptions,
  type HerdrAgentSpawnerOptions,
  type HerdrCommandExecutor,
  type HerdrCommandResult,
  type HerdrHostDriverOptions,
  type OpenCockpitOptions,
  type RunTemplateOptions,
  type RunTerminalOptions,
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
  type HerdrActionId,
  type HerdrActionResult,
  type HerdrBlockedAlert,
  type RestoreHerdrSessionResult,
} from './state'

export const HERDR_MOD_DIR = resolve(import.meta.dirname, '../mods/supersonic')
export const HERDR_MOD_MANIFEST_PATH = resolve(HERDR_MOD_DIR, 'mod.json')
export const HERDR_TEMPLATES_DIR = resolve(import.meta.dirname, '../templates')

export function loadBundledHerdrModManifest(): HerdrModJson {
  return validateHerdrModJson(readFileSync(HERDR_MOD_MANIFEST_PATH, 'utf8'))
}

export function loadBundledHerdrTemplates(): HerdrTemplate[] {
  const files = readdirSync(HERDR_TEMPLATES_DIR)
    .filter((file) => file.endsWith('.md'))
    .toSorted()
  return files.map((file) =>
    validateHerdrTemplate(readFileSync(resolve(HERDR_TEMPLATES_DIR, file), 'utf8')),
  )
}
