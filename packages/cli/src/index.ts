import { runCli } from './cli'

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const result = await runCli(argv)
  if (result.stdout) {
    process.stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  return result.exitCode
}

if (import.meta.main) {
  process.exitCode = await main()
}
