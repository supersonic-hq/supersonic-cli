import { describe, expect, it, vi } from 'vitest'
import { main } from './index'

describe('CLI main entrypoint', () => {
  it('writes stdout and returns 0 on --version', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const code = await main(['--version'])
    expect(code).toBe(0)
    expect(stdoutSpy).toHaveBeenCalledWith('0.1.0\n')
    stdoutSpy.mockRestore()
  })

  it('writes stderr and returns 1 on unknown command', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const code = await main(['bad-cmd'])
    expect(code).toBe(1)
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown command: bad-cmd'))
    stderrSpy.mockRestore()
  })
})
