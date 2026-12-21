import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SUPERSONIC_VERSION, validateHerdrModJson, type HerdrModJson } from '@supersonic/core'

export interface HerdrPluginMetadata {
  readonly id: 'supersonic'
  readonly version: string
}

export function getHerdrPluginMetadata(): HerdrPluginMetadata {
  return {
    id: 'supersonic',
    version: SUPERSONIC_VERSION,
  }
}

export const HERDR_MOD_DIR = resolve(import.meta.dirname, '../mods/supersonic')
export const HERDR_MOD_MANIFEST_PATH = resolve(HERDR_MOD_DIR, 'mod.json')

export function loadBundledHerdrModManifest(): HerdrModJson {
  return validateHerdrModJson(readFileSync(HERDR_MOD_MANIFEST_PATH, 'utf8'))
}
