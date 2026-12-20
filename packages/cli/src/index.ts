import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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

function isMainModule(): boolean {
  if ('main' in import.meta && Boolean((import.meta as { main?: boolean }).main)) {
    return true
  }
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  process.exitCode = await main()
}
