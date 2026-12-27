import { readFile } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import {
  BOARD_SCOPE_FLAG,
  CliInputError,
  GLOBAL_CRUD_FLAGS,
  PROJECT_SCOPE_FLAG,
  type CommandGroupSpec,
  type FlagSpec,
  type PositionalSpec,
  type SubcommandSpec,
} from './crud-spec-types'
import { WORK_CRUD_COMMAND_GROUPS } from './crud-spec-work'
import { WORKSPACE_CRUD_COMMAND_GROUPS } from './crud-spec-workspace'

export {
  BOARD_SCOPE_FLAG,
  CliInputError,
  GLOBAL_CRUD_FLAGS,
  PROJECT_SCOPE_FLAG,
  type CommandGroupSpec,
  type CommonFlagScope,
  type FlagSpec,
  type FlagType,
  type McpToolMapping,
  type PositionalSpec,
  type SubcommandSpec,
} from './crud-spec-types'

export const CRUD_COMMAND_GROUPS: readonly CommandGroupSpec[] = [
  ...WORK_CRUD_COMMAND_GROUPS,
  ...WORKSPACE_CRUD_COMMAND_GROUPS,
]

export function getCommandGroupSpec(groupName: string): CommandGroupSpec {
  const found = CRUD_COMMAND_GROUPS.find((group) => group.name === groupName)
  if (!found) {
    throw new Error(`Unknown CRUD command group: ${groupName}`)
  }
  return found
}

export function getEffectiveFlags(spec: SubcommandSpec): FlagSpec[] {
  const out: FlagSpec[] = [...(spec.flags ?? [])]
  if (spec.common?.project) {
    out.push(PROJECT_SCOPE_FLAG)
  }
  if (spec.common?.board) {
    out.push(BOARD_SCOPE_FLAG)
  }
  out.push(...GLOBAL_CRUD_FLAGS)
  return out
}

function formatFlagLine(flag: FlagSpec): string {
  const names = [flag.name, ...(flag.aliases ?? [])].join(', ')
  const valuePart =
    flag.type === 'boolean' && flag.booleanValue !== 'optional'
      ? ''
      : flag.valueName
        ? ` ${flag.valueName}`
        : flag.type === 'boolean'
          ? ' [true|false]'
          : ' VALUE'
  const left = `  ${names}${valuePart}`
  const pad = Math.max(2, 30 - left.length)
  const reqSuffix = flag.required ? ' (required)' : ''
  return `${left}${' '.repeat(pad)}${flag.description}${reqSuffix}`
}

function formatPositionalsSignature(positionals: readonly PositionalSpec[] | undefined): string {
  if (!positionals || positionals.length === 0) {
    return ''
  }
  return positionals
    .map((pos) => {
      const suffix = pos.variadic ? '...' : ''
      return pos.required ? `<${pos.name}${suffix}>` : `[${pos.name}${suffix}]`
    })
    .join(' ')
}

export function formatSubcommandHelp(group: CommandGroupSpec, sub: SubcommandSpec): string {
  const cmdHead = sub.name ? `supersonic ${group.name} ${sub.name}` : `supersonic ${group.name}`
  const posSig = formatPositionalsSignature(sub.positionals)
  const usageLine = posSig ? `${cmdHead} ${posSig} [options]` : `${cmdHead} [options]`
  const lines: string[] = ['Usage:', `  ${usageLine}`, '', 'Description:', `  ${sub.summary}`]

  if (sub.positionals && sub.positionals.length > 0) {
    lines.push('', 'Arguments:')
    for (const pos of sub.positionals) {
      const left = `  ${pos.name}`
      const pad = Math.max(2, 20 - left.length)
      lines.push(`${left}${' '.repeat(pad)}${pos.description}`)
    }
  }

  const commandFlags = sub.flags ?? []
  const commonFlags: FlagSpec[] = []
  if (sub.common?.project) commonFlags.push(PROJECT_SCOPE_FLAG)
  if (sub.common?.board) commonFlags.push(BOARD_SCOPE_FLAG)
  commonFlags.push(...GLOBAL_CRUD_FLAGS)

  if (commandFlags.length > 0) {
    lines.push('', 'Options:')
    for (const flag of commandFlags) {
      lines.push(formatFlagLine(flag))
    }
  }

  lines.push('', commandFlags.length > 0 ? 'Common Options:' : 'Options:')
  for (const flag of commonFlags) {
    lines.push(formatFlagLine(flag))
  }
  lines.push('  -h, --help                  Show help')

  return `${lines.join('\n')}\n`
}

export function formatGroupHelp(group: CommandGroupSpec): string {
  if (group.leaf) {
    return formatSubcommandHelp(group, group.leaf)
  }
  const subs = group.subcommands ?? []
  const lines: string[] = [
    'Usage:',
    `  supersonic ${group.name} <subcommand> [options]`,
    '',
    'Description:',
    `  ${group.summary}`,
    '',
    'Subcommands:',
  ]

  for (const sub of subs) {
    const posSig = formatPositionalsSignature(sub.positionals)
    const left = `  ${sub.name}${posSig ? ` ${posSig}` : ''}`
    const pad = Math.max(2, 26 - left.length)
    lines.push(`${left}${' '.repeat(pad)}${sub.summary}`)
  }

  const hasProject = subs.some((s) => s.common?.project)
  const hasBoard = subs.some((s) => s.common?.board)
  lines.push('', 'Common Options:')
  if (hasProject) lines.push(formatFlagLine(PROJECT_SCOPE_FLAG))
  if (hasBoard) lines.push(formatFlagLine(BOARD_SCOPE_FLAG))
  for (const flag of GLOBAL_CRUD_FLAGS) {
    lines.push(formatFlagLine(flag))
  }
  lines.push(
    '  -h, --help                  Show help (or <subcommand> --help for subcommand flags)',
  )

  return `${lines.join('\n')}\n`
}

export interface ParsedCommandInput {
  readonly help: boolean
  readonly positionals: readonly string[]
  readonly strings: ReadonlyMap<string, string>
  readonly booleans: ReadonlyMap<string, boolean>
  readonly integers: ReadonlyMap<string, number | null>
  readonly stringArrays: ReadonlyMap<string, readonly string[]>
  readonly integerArrays: ReadonlyMap<string, readonly number[]>
  readonly rawJsonFlags: ReadonlyMap<string, string>
  readonly seenFlags: ReadonlySet<string>
}

function parseBoolToken(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false
  }
  throw new CliInputError(
    'invalid_boolean',
    `Invalid boolean value "${raw}" for ${flagName}. Expected true or false.`,
  )
}

function isBoolLiteral(raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  return (
    normalized === 'true' ||
    normalized === 'false' ||
    normalized === '1' ||
    normalized === '0' ||
    normalized === 'yes' ||
    normalized === 'no'
  )
}

function parseIntegerToken(raw: string, spec: FlagSpec): number | null {
  const trimmed = raw.trim()
  if (
    spec.nullable &&
    (trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none')
  ) {
    return null
  }
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliInputError('invalid_integer', `Invalid integer "${raw}" for ${spec.name}.`)
  }
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n)) {
    throw new CliInputError('invalid_integer', `Invalid integer "${raw}" for ${spec.name}.`)
  }
  if (spec.min !== undefined && n < spec.min) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid value "${raw}" for ${spec.name}: must be >= ${String(spec.min)}.`,
    )
  }
  if (spec.max !== undefined && n > spec.max) {
    throw new CliInputError(
      'invalid_integer',
      `Invalid value "${raw}" for ${spec.name}: must be <= ${String(spec.max)}.`,
    )
  }
  return n
}

export function parseCommandArgs(
  spec: SubcommandSpec,
  args: readonly string[],
): ParsedCommandInput {
  const effectiveFlags = getEffectiveFlags(spec)
  const flagByToken = new Map<string, FlagSpec>()
  for (const flag of effectiveFlags) {
    flagByToken.set(flag.name, flag)
    for (const alias of flag.aliases ?? []) {
      flagByToken.set(alias, flag)
    }
  }

  const strings = new Map<string, string>()
  const booleans = new Map<string, boolean>()
  const integers = new Map<string, number | null>()
  const stringArrays = new Map<string, string[]>()
  const integerArrays = new Map<string, number[]>()
  const rawJsonFlags = new Map<string, string>()
  const seenFlags = new Set<string>()
  const positionals: string[] = []
  let help = false

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!

    if (token === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }

    if (token === '-h' || token === '--help') {
      help = true
      continue
    }

    if (!token.startsWith('-') || token === '-') {
      positionals.push(token)
      continue
    }

    const eqIdx = token.indexOf('=')
    const rawName = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined

    const flagSpec = flagByToken.get(rawName)
    if (!flagSpec) {
      throw new CliInputError(
        'unknown_flag',
        `Unknown option "${rawName}". Run with --help to see supported options.`,
      )
    }

    seenFlags.add(flagSpec.name)

    if (flagSpec.type === 'boolean') {
      if (inlineValue !== undefined) {
        booleans.set(flagSpec.name, parseBoolToken(inlineValue, flagSpec.name))
      } else if (flagSpec.booleanValue === 'optional') {
        const next = args[i + 1]
        if (next !== undefined && isBoolLiteral(next)) {
          booleans.set(flagSpec.name, parseBoolToken(next, flagSpec.name))
          i += 1
        } else {
          booleans.set(flagSpec.name, true)
        }
      } else {
        booleans.set(flagSpec.name, true)
      }
      continue
    }

    let rawVal: string
    if (inlineValue !== undefined) {
      rawVal = inlineValue
    } else {
      const next = args[i + 1]
      if (next === undefined) {
        throw new CliInputError('missing_flag_value', `Missing value for ${rawName}.`)
      }
      rawVal = next
      i += 1
    }

    if (flagSpec.type === 'string') {
      if (flagSpec.enum && !flagSpec.enum.includes(rawVal)) {
        throw new CliInputError(
          'invalid_enum_value',
          `Invalid value "${rawVal}" for ${flagSpec.name}. Expected one of: ${flagSpec.enum.join(', ')}.`,
        )
      }
      strings.set(flagSpec.name, rawVal)
      continue
    }

    if (flagSpec.type === 'json') {
      rawJsonFlags.set(flagSpec.name, rawVal)
      continue
    }

    if (flagSpec.type === 'integer') {
      integers.set(flagSpec.name, parseIntegerToken(rawVal, flagSpec))
      continue
    }

    if (flagSpec.type === 'string[]') {
      const list = stringArrays.get(flagSpec.name) ?? []
      list.push(rawVal)
      stringArrays.set(flagSpec.name, list)
      continue
    }

    if (flagSpec.type === 'integer[]') {
      const parsedInt = parseIntegerToken(rawVal, { ...flagSpec, nullable: false })
      if (parsedInt === null) {
        throw new CliInputError(
          'invalid_integer',
          `Invalid integer "${rawVal}" for ${flagSpec.name}.`,
        )
      }
      const list = integerArrays.get(flagSpec.name) ?? []
      list.push(parsedInt)
      integerArrays.set(flagSpec.name, list)
    }
  }

  return {
    help,
    positionals,
    strings,
    booleans,
    integers,
    stringArrays,
    integerArrays,
    rawJsonFlags,
    seenFlags,
  }
}

export function splitGroupSubcommand(
  group: CommandGroupSpec,
  args: readonly string[],
): {
  readonly subcommand?: SubcommandSpec
  readonly remainingArgs: readonly string[]
  readonly showGroupHelp: boolean
} {
  if (group.leaf) {
    return {
      subcommand: group.leaf,
      remainingArgs: args,
      showGroupHelp: false,
    }
  }

  const subs = group.subcommands ?? []
  const subByName = new Map(subs.map((sub) => [sub.name, sub]))

  // Locate first non-flag positional (skipping leading global flags passed before subcommand,
  // such as `supersonic --project P tasks list --json` forwarded as `['--project', 'P', 'list', '--json']`).
  const globalValueFlags = new Set(['--project', '--board', '--server'])
  const globalBoolFlags = new Set(['--json', '--readonly'])
  let subIndex = -1

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (token === '-h' || token === '--help') {
      if (subIndex < 0) {
        return { remainingArgs: args, showGroupHelp: true }
      }
      break
    }
    if (token === '--') {
      break
    }
    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=')
      const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token
      if (globalValueFlags.has(name) && eqIdx < 0) {
        i += 1
      } else if (!globalValueFlags.has(name) && !globalBoolFlags.has(name)) {
        // Unknown leading flag before any subcommand -> let caller report or show group help
        throw new CliInputError(
          'unknown_flag',
          `Unknown option "${name}" for "${group.name}". Run "supersonic ${group.name} --help" for usage.`,
        )
      }
      continue
    }
    subIndex = i
    break
  }

  if (subIndex < 0) {
    return { remainingArgs: args, showGroupHelp: true }
  }

  const rawSub = args[subIndex]!
  const matched = subByName.get(rawSub)
  if (!matched) {
    const available = subs.map((s) => s.name).join(', ')
    throw new CliInputError(
      'unknown_subcommand',
      `Unknown ${group.name} subcommand "${rawSub}". Available subcommands: ${available}.`,
    )
  }

  const remainingArgs = [...args.slice(0, subIndex), ...args.slice(subIndex + 1)]
  return {
    subcommand: matched,
    remainingArgs,
    showGroupHelp: false,
  }
}

export interface StdinReaderState {
  consumed: boolean
  firstFlag?: string
}

export function createStdinState(): StdinReaderState {
  return { consumed: false }
}

function readStreamUtf8(stream: Readable): Promise<string> {
  return new Promise((resolveText, rejectText) => {
    const chunks: string[] = []
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string | Buffer) => {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    stream.once('end', () => {
      resolveText(chunks.join(''))
    })
    stream.once('error', rejectText)
  })
}

export async function loadTextInput(
  raw: string,
  flagName: string,
  stdin: Readable,
  stdinState: StdinReaderState,
): Promise<string> {
  if (raw === '-') {
    if (stdinState.consumed) {
      throw new CliInputError(
        'duplicate_stdin',
        `Cannot read stdin ("-") more than once in a single command (already used by ${stdinState.firstFlag ?? 'another flag'}, repeated by ${flagName}).`,
      )
    }
    stdinState.consumed = true
    stdinState.firstFlag = flagName
    return await readStreamUtf8(stdin)
  }

  if (raw.startsWith('@') && raw.length > 1) {
    const filePath = raw.slice(1)
    try {
      return await readFile(filePath, 'utf8')
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new CliInputError(
        'file_read_error',
        `Failed to read ${flagName} file "${filePath}": ${reason}`,
      )
    }
  }

  return raw
}

export async function loadJsonInput(
  raw: string,
  flagName: string,
  stdin: Readable,
  stdinState: StdinReaderState,
): Promise<unknown> {
  const text = await loadTextInput(raw, flagName, stdin, stdinState)
  try {
    return JSON.parse(text) as unknown
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new CliInputError('invalid_json', `Invalid JSON for ${flagName}: ${reason}`)
  }
}

export function parseNullableStringValue(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'none') {
    return null
  }
  return raw
}
