import { describe, expect, it } from 'vitest'
import {
  BOARD_SCOPE_FLAG,
  CURSOR_FLAG,
  CliInputError,
  GLOBAL_CRUD_FLAGS,
  PROJECT_SCOPE_FLAG,
  RECURRING_SCHEDULE_FLAGS,
  RUN_ID_FLAG,
  STRICT_RUN_ID_FLAG,
} from './crud-spec-types'

describe('crud-spec-types', () => {
  it('constructs CliInputError with structured error code', () => {
    const err = new CliInputError('invalid_flag', 'Bad flag value')
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('CliInputError')
    expect(err.code).toBe('invalid_flag')
    expect(err.message).toBe('Bad flag value')
  })

  it('declares expected global, scope, run-id, cursor, and recurring schedule flags', () => {
    expect(GLOBAL_CRUD_FLAGS.map((f) => f.name)).toEqual(['--json', '--readonly', '--server'])
    expect(PROJECT_SCOPE_FLAG.name).toBe('--project')
    expect(BOARD_SCOPE_FLAG.name).toBe('--board')
    expect(RUN_ID_FLAG.name).toBe('--run-id')
    expect(STRICT_RUN_ID_FLAG.name).toBe('--run-id')
    expect(CURSOR_FLAG.name).toBe('--cursor')

    const cadenceFlag = RECURRING_SCHEDULE_FLAGS.find((f) => f.name === '--cadence')
    expect(cadenceFlag?.enum).toEqual(['daily', 'weekly', 'monthly'])
    const dayOfWeek = RECURRING_SCHEDULE_FLAGS.find((f) => f.name === '--day-of-week')
    expect(dayOfWeek?.type).toBe('integer[]')
    expect(dayOfWeek?.min).toBe(1)
    expect(dayOfWeek?.max).toBe(7)
  })
})
