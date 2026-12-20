import { SUPERSONIC_VERSION } from '@supersonic/core'

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

const HELP_TEXT = `supersonic ${SUPERSONIC_VERSION}

Usage:
  supersonic <command> [options]

Commands:
  login    Authenticate with Supersonic (OAuth or API key)
  mcp      Run the local MCP stdio bridge backed by stored credentials
  tui      Open the live Supersonic task cockpit
  runner   Run the opt-in autonomous queue runner

Options:
  -h, --help     Show help
  -v, --version  Show version
`

export function runCli(argv: readonly string[]): CliResult {
  const [command] = argv

  if (!command || command === '-h' || command === '--help') {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' }
  }

  if (command === '-v' || command === '--version') {
    return { exitCode: 0, stdout: `${SUPERSONIC_VERSION}\n`, stderr: '' }
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Unknown command: ${command}\nRun "supersonic --help" for usage.\n`,
  }
}
