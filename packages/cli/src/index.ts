import { runCli, type CliRuntimeContext } from './cli'

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  ctx: CliRuntimeContext = {},
): Promise<number> {
  const stdout = ctx.stdout ?? process.stdout
  const result = await runCli(argv, {
    ...ctx,
    stdout,
  })
  if (result.stdout) {
    stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  return result.exitCode
}

if (import.meta.main) {
  process.exitCode = await main()
}
