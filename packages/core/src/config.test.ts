import { describe, expect, it } from 'vitest'
import { parseSupersonicProjectConfig, SUPERSONIC_VERSION } from './config'

describe('parseSupersonicProjectConfig', () => {
  it('parses valid .supersonic.json content', () => {
    const config = parseSupersonicProjectConfig(
      JSON.stringify({
        project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
        board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
      }),
    )

    expect(config).toEqual({
      project_id: '1c4f7a99-49f2-4b51-90a8-cfa74e4d18f7',
      board_id: 'c4a60829-f2ef-41bc-a26e-80e4ba66c873',
    })
    expect(SUPERSONIC_VERSION).toBe('0.1.0')
  })

  it('rejects non-UUID project_id values', () => {
    expect(() =>
      parseSupersonicProjectConfig(JSON.stringify({ project_id: 'not-a-uuid' })),
    ).toThrow()
  })
})
