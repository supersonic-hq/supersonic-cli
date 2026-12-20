import { runCli } from './cli'

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const result = runCli(argv)
  if (result.stdout) {
    process.stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  return result.exitCode
}

if (import.meta.main) {
  process.exitCode = main()
}
