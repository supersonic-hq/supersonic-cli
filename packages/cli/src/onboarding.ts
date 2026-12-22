import { homedir } from 'node:os'
import { basename } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import {
  PROJECT_CONFIG_FILENAME,
  detectTerminalEnvironment,
  formatSshPortForwardHint,
  formatTerminalLinkLine,
  loadCredential,
  loginWithApiKey,
  loginWithOAuthDevice,
  loginWithOAuthLoopback,
  openWebUrl,
  projectsWebUrl,
  type ProjectSummary,
  type StoredCredential,
  type TuiPalette,
  type WebOpenerCommandRunner,
} from '@supersonic/core'
import {
  PromptCancelledError,
  clampLine,
  joinLeftRight,
  promptActionKey,
  promptSelect,
  promptText,
  renderOnboardingHeader,
  type ActionKeyChoice,
  type SelectOption,
} from './prompt-ui'
import {
  detectAvailableAgents,
  type BinaryInstalledChecker,
  type DetectedAgentOption,
} from './runner-wizard'

export function normalizeProjectMatchName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function findRepoMatchedProjectIndex(
  projects: readonly ProjectSummary[],
  repoRoot: string,
): number {
  const dirName = basename(repoRoot)
  const target = normalizeProjectMatchName(dirName)
  if (!target) {
    return -1
  }
  return projects.findIndex((project) => normalizeProjectMatchName(project.name) === target)
}

export function formatDisplayPath(dirPath: string, homeDir: string = homedir()): string {
  if (!homeDir) {
    return dirPath
  }
  const normalizedHome = homeDir.endsWith('/') ? homeDir.slice(0, -1) : homeDir
  if (dirPath === normalizedHome) {
    return '~'
  }
  if (dirPath.startsWith(`${normalizedHome}/`)) {
    return `~${dirPath.slice(normalizedHome.length)}`
  }
  return dirPath
}

export function shortUuid(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}

export function isForbiddenCreateProjectError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /\bforbidden\b|\b403\b|all_projects|selected projects/i.test(message)
}

export interface CorruptCredentialsCardOptions {
  filePath: string
  reason: string
  width: number
  palette: TuiPalette
}

export function renderCorruptCredentialsSummary(options: CorruptCredentialsCardOptions): string[] {
  const { filePath, reason, width, palette } = options
  return [
    ...renderOnboardingHeader({
      title: 'Credentials issue',
      subtitle: 'Stored credentials could not be read',
      width,
      palette,
    }),
    clampLine(`${palette.boldAmber('!')} ${palette.paper(filePath)}`, width),
    clampLine(`  ${palette.slate(reason)}`, width),
  ]
}

export type SignInMethodChoice = 'loopback' | 'device' | 'api_key'

export function buildSignInMethodOptions(isHeadless: boolean): SelectOption<SignInMethodChoice>[] {
  const loopbackOption: SelectOption<SignInMethodChoice> = {
    value: 'loopback',
    label: 'Browser OAuth',
    ...(isHeadless ? {} : { badge: 'recommended', badgeTone: 'teal' as const }),
    description: isHeadless
      ? 'Local callback server (requires port forwarding over SSH)'
      : 'Opens your browser to sign in',
    aliases: ['browser', 'oauth', 'loopback'],
  }

  const deviceOption: SelectOption<SignInMethodChoice> = {
    value: 'device',
    label: 'Device code',
    ...(isHeadless ? { badge: 'recommended', badgeTone: 'teal' as const } : {}),
    description: isHeadless
      ? 'SSH/headless detected — enter a short code in any browser'
      : 'Enter a short code in any browser',
    aliases: ['device', 'code'],
  }

  const apiKeyOption: SelectOption<SignInMethodChoice> = {
    value: 'api_key',
    label: 'API key',
    description: 'Paste an account-scoped key',
    aliases: ['api', 'key', 'apikey', 'api-key'],
  }

  return isHeadless
    ? [deviceOption, loopbackOption, apiKeyOption]
    : [loopbackOption, deviceOption, apiKeyOption]
}

export interface InteractiveSignInOptions {
  serverUrl: string
  configDir: string
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  openBrowser: (url: string) => void | Promise<void>
  corruptInfo?: { filePath: string; reason: string }
  signal?: AbortSignal
}

export type InteractiveSignInResult =
  | { status: 'signed_in'; credential: StoredCredential; method: SignInMethodChoice }
  | { status: 'cancelled' }

export async function runInteractiveSignInStep(
  options: InteractiveSignInOptions,
): Promise<InteractiveSignInResult> {
  const { serverUrl, configDir, env, platform, palette, width, input, output } = options
  const environment = detectTerminalEnvironment({ env, platform })

  try {
    if (options.corruptInfo) {
      const recoveryChoice = await promptSelect<'reauth' | 'exit'>({
        header: {
          title: 'Credentials issue',
          subtitle: 'Stored credentials could not be read',
          step: '1/2',
        },
        contextLine: `${options.corruptInfo.filePath} — ${options.corruptInfo.reason}`,
        items: [
          {
            value: 'reauth',
            label: 'Sign in again',
            badge: 'recommended',
            badgeTone: 'teal',
            description: 'Replace the broken credentials file cleanly',
            aliases: ['login', 'reauth', 'yes'],
          },
          {
            value: 'exit',
            label: 'Exit',
            description: 'Inspect or fix the file manually',
            aliases: ['quit', 'no'],
          },
        ],
        palette,
        width,
        input,
        output,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (recoveryChoice === 'exit') {
        return { status: 'cancelled' }
      }
    }

    const methods = buildSignInMethodOptions(environment.isHeadless)
    let errorBanner: string | undefined

    for (;;) {
      const choice = await promptSelect<SignInMethodChoice>({
        header: {
          title: 'First-time setup',
          subtitle: 'Shared task boards, docs & autonomous coding agents',
          step: '1/2',
        },
        contextLine: errorBanner ? `${serverUrl} · ${errorBanner}` : `Sign in to ${serverUrl}`,
        items: methods,
        initialIndex: 0,
        filterable: false,
        palette,
        width,
        input,
        output,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      errorBanner = undefined

      try {
        if (choice === 'api_key') {
          const apiKey = await promptText({
            header: {
              title: 'Sign in with API key',
              subtitle: `Server: ${serverUrl}`,
              step: '1/2',
            },
            label: 'Paste your Supersonic API key',
            hint: 'Input is masked and stored with 0600 permissions',
            masked: true,
            validate: (val) => (val.trim().length === 0 ? 'API key must not be empty.' : undefined),
            palette,
            width,
            input,
            output,
            ...(options.signal ? { signal: options.signal } : {}),
          })
          const redacted = await loginWithApiKey({
            apiKey,
            serverUrl,
            configDir,
            ...(options.signal ? { signal: options.signal } : {}),
          })
          const stored = loadCredential(configDir, serverUrl)
          if (!stored) {
            throw new Error('Credential was not persisted after sign-in.')
          }
          output.write(
            `${clampLine(`${palette.teal('✓')} ${palette.boldPaper('Signed in')} ${palette.slate(`via API key (${redacted.token_preview})`)}`, width)}\n`,
          )
          return { status: 'signed_in', credential: stored, method: choice }
        }

        if (choice === 'device') {
          const redacted = await loginWithOAuthDevice({
            serverUrl,
            configDir,
            ...(options.signal ? { signal: options.signal } : {}),
            onVerification: async (prompt) => {
              const target = prompt.verificationUriComplete ?? prompt.verificationUri
              output.write(
                `${clampLine(`${palette.teal('→')} Open ${formatTerminalLinkLine(prompt.verificationUri)}`, width)}\n`,
              )
              output.write(
                `${clampLine(`  Enter code: ${palette.boldOrange(prompt.userCode)}`, width)}\n`,
              )
              if (environment.canOpenLocalBrowser) {
                await options.openBrowser(target)
              }
              output.write(
                `${clampLine(palette.slate('  Waiting for browser approval…'), width)}\n`,
              )
            },
          })
          const stored = loadCredential(configDir, serverUrl)
          if (!stored) {
            throw new Error('Credential was not persisted after sign-in.')
          }
          output.write(
            `${clampLine(`${palette.teal('✓')} ${palette.boldPaper('Signed in')} ${palette.slate(`via device code (${redacted.token_preview})`)}`, width)}\n`,
          )
          return { status: 'signed_in', credential: stored, method: choice }
        }

        const redacted = await loginWithOAuthLoopback({
          serverUrl,
          configDir,
          ...(options.signal ? { signal: options.signal } : {}),
          onAuthorizeUrl: async (url, info) => {
            if (environment.canOpenLocalBrowser) {
              output.write(
                `${clampLine(`${palette.teal('→')} Opening browser for Supersonic sign-in…`, width)}\n`,
              )
              await options.openBrowser(url)
            } else {
              if (environment.isSsh) {
                output.write(
                  `${clampLine(palette.amber(`Forward callback port: ${formatSshPortForwardHint(info.port)}`), width)}\n`,
                )
              }
              output.write(
                `${clampLine(`${palette.teal('→')} Open: ${formatTerminalLinkLine(url)}`, width)}\n`,
              )
            }
            output.write(`${clampLine(palette.slate('  Waiting for sign-in callback…'), width)}\n`)
          },
        })
        const stored = loadCredential(configDir, serverUrl)
        if (!stored) {
          throw new Error('Credential was not persisted after sign-in.')
        }
        output.write(
          `${clampLine(`${palette.teal('✓')} ${palette.boldPaper('Signed in')} ${palette.slate(`via Browser OAuth (${redacted.token_preview})`)}`, width)}\n`,
        )
        return { status: 'signed_in', credential: stored, method: choice }
      } catch (err) {
        if (err instanceof PromptCancelledError) {
          return { status: 'cancelled' }
        }
        const message = err instanceof Error ? err.message : String(err)
        output.write(`${clampLine(palette.coral(`Sign-in failed: ${message}`), width)}\n`)
        errorBanner = `Last attempt failed: ${message}`
      }
    }
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      return { status: 'cancelled' }
    }
    throw err
  }
}

export interface CreateProjectBlockedChoiceOptions {
  serverUrl: string
  hasExistingProjects: boolean
  canReauthOAuth: boolean
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  openBrowser?: (url: string) => void | Promise<void>
  runOpenerCommand?: WebOpenerCommandRunner
  signal?: AbortSignal
}

export type CreateProjectBlockedAction = 'oauth' | 'back' | 'exit'

export async function handleCreateProjectForbidden(
  options: CreateProjectBlockedChoiceOptions,
): Promise<CreateProjectBlockedAction> {
  const projectsUrl = projectsWebUrl(options.serverUrl)
  const items: SelectOption<'open_web' | 'oauth' | 'back' | 'exit'>[] = [
    {
      value: 'open_web',
      label: `Open ${projectsUrl}`,
      badge: 'browser',
      badgeTone: 'teal',
      description: 'Create a project in the web app',
      aliases: ['open', 'web', 'browser'],
    },
  ]

  if (options.canReauthOAuth) {
    items.push({
      value: 'oauth',
      label: 'Sign in with OAuth',
      badge: 'recommended',
      badgeTone: 'teal',
      description: 'OAuth grants can create projects directly from the CLI',
      aliases: ['oauth', 'login'],
    })
  }

  if (options.hasExistingProjects) {
    items.push({
      value: 'back',
      label: 'Back to project list',
      aliases: ['back'],
    })
  } else {
    items.push({
      value: 'exit',
      label: 'Exit',
      aliases: ['exit', 'quit'],
    })
  }

  const action = await promptSelect({
    header: {
      title: 'Project creation restricted',
      subtitle: 'Selected-projects API keys cannot create new projects',
    },
    contextLine: `Create one at ${projectsUrl} or sign in with OAuth.`,
    items,
    palette: options.palette,
    width: options.width,
    input: options.input,
    output: options.output,
    ...(options.signal ? { signal: options.signal } : {}),
  })

  if (action === 'open_web') {
    const result = await openWebUrl(projectsUrl, {
      env: options.env,
      platform: options.platform,
      isTty: true,
      label: 'Supersonic Projects',
      ...(options.runOpenerCommand ? { runCommand: options.runOpenerCommand } : {}),
      ...(options.openBrowser ? { openSystemBrowser: options.openBrowser } : {}),
    })
    options.output.write(`${clampLine(options.palette.teal(result.output), options.width)}\n`)
    return options.hasExistingProjects ? 'back' : 'exit'
  }

  return action
}

export interface ReadyAgentSummaryItem {
  displayName: string
  badge: 'MCP ✓' | 'CLI+Skills' | 'needs setup'
  tone: 'teal' | 'amber'
}

export function formatReadyAgentsSummary(
  agents: readonly DetectedAgentOption[],
): ReadyAgentSummaryItem[] {
  const items: ReadyAgentSummaryItem[] = []
  for (const agent of agents) {
    if (agent.isCustom) {
      continue
    }
    if (!agent.installed && !agent.mcpConfigured) {
      continue
    }
    if (agent.mcpConfigured) {
      items.push({ displayName: agent.displayName, badge: 'MCP ✓', tone: 'teal' })
    } else if (agent.id === 'pi') {
      items.push({ displayName: agent.displayName, badge: 'CLI+Skills', tone: 'teal' })
    } else {
      items.push({ displayName: agent.displayName, badge: 'needs setup', tone: 'amber' })
    }
  }
  return items
}

export interface ReadyCardRenderOptions {
  projectName: string
  boardName: string
  boardKey?: string
  configPathLabel?: string
  agents: readonly ReadyAgentSummaryItem[]
  width: number
  palette: TuiPalette
}

export function renderReadyCardLines(options: ReadyCardRenderOptions): string[] {
  const { projectName, boardName, boardKey, agents, width, palette } = options
  const configLabel = options.configPathLabel ?? PROJECT_CONFIG_FILENAME
  const boardDisplay = boardKey ? `${boardName} [${boardKey}]` : boardName
  const cardWidth = Math.min(Math.max(32, width), 76)

  const lines: string[] = [
    ...renderOnboardingHeader({
      title: 'Ready',
      subtitle: 'Workspace linked and ready to fly',
      step: 'Ready',
      width,
      palette,
    }),
    clampLine(
      `${palette.teal('✓')} ${palette.boldPaper(`Linked ${projectName} / ${boardDisplay}`)} ${palette.slate(`→ ${configLabel}`)}`,
      width,
    ),
    '',
  ]

  if (agents.length === 0) {
    lines.push(
      clampLine(
        `${palette.boldPaper('Coding agents:')} ${palette.slate('none detected on PATH yet')}`,
        width,
      ),
    )
  } else {
    lines.push(clampLine(palette.boldPaper('Detected coding agents:'), width))
    for (const agent of agents) {
      const badgeText =
        agent.tone === 'teal' ? palette.teal(agent.badge) : palette.amber(agent.badge)
      const row = joinLeftRight(`  ${palette.paper(agent.displayName)}`, badgeText, cardWidth)
      lines.push(clampLine(row, width))
    }
  }

  return lines
}

export type ReadyHandoffAction = 'open_tui' | 'configure_agent' | 'configure_runner' | 'cancelled'

export interface ReadyHandoffOptions {
  projectName: string
  boardName: string
  boardKey?: string
  workspaceDir: string
  homeDir?: string
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  palette: TuiPalette
  width: number
  input: Readable
  output: Writable
  isBinaryInstalled?: BinaryInstalledChecker
  signal?: AbortSignal
}

export async function runReadyHandoffStep(
  options: ReadyHandoffOptions,
): Promise<ReadyHandoffAction> {
  const detected = detectAvailableAgents({
    workspaceDir: options.workspaceDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    env: options.env,
    platform: options.platform,
    ...(options.isBinaryInstalled ? { isBinaryInstalled: options.isBinaryInstalled } : {}),
  })
  const summary = formatReadyAgentsSummary(detected)
  const cardLines = renderReadyCardLines({
    projectName: options.projectName,
    boardName: options.boardName,
    ...(options.boardKey ? { boardKey: options.boardKey } : {}),
    agents: summary,
    width: options.width,
    palette: options.palette,
  })

  const actions: ActionKeyChoice<'open_tui' | 'configure_agent' | 'configure_runner'>[] = [
    {
      key: 'enter',
      keyLabel: 'Enter',
      label: 'Open TUI board',
      value: 'open_tui',
      primary: true,
    },
    {
      key: 'a',
      keyLabel: 'a',
      label: 'Configure agent MCP/skills',
      value: 'configure_agent',
    },
    {
      key: 'r',
      keyLabel: 'r',
      label: 'Set up autonomous runner',
      value: 'configure_runner',
    },
  ]

  try {
    return await promptActionKey({
      lines: cardLines,
      actions,
      palette: options.palette,
      width: options.width,
      input: options.input,
      output: options.output,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      return 'cancelled'
    }
    throw err
  }
}
